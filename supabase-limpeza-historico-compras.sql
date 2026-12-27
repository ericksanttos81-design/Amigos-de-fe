-- Somente oculta itens na tabela administrativa; nao remove compras ou lancamentos.
-- Teste em banco isolado e aplique antes de ativar a limpeza no servidor.
begin;

create table public.amigos_historico_compras_lotes (
  slot text primary key,
  cutoff bigint not null,
  groups_data jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);
alter table public.amigos_historico_compras_lotes enable row level security;
revoke all on public.amigos_historico_compras_lotes from public, anon, authenticated, service_role;

create function public.amigos_reservar_lote_historico_compras(
  p_slot text, p_cutoff bigint, p_groups jsonb
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  item jsonb;
  count_items integer := 0;
  result jsonb;
begin
  if p_slot is null or p_slot !~ '^(30|60):[0-9]+$' or p_cutoff is null or p_cutoff < 0
    or jsonb_typeof(p_groups) is distinct from 'array' or jsonb_array_length(p_groups) > 50 then
    raise exception 'Lote de limpeza invalido';
  end if;
  for item in select value from jsonb_array_elements(p_groups)
  loop
    if jsonb_typeof(item) is distinct from 'object'
      or jsonb_typeof(item->'email') is distinct from 'string'
      or jsonb_typeof(item->'generation') is distinct from 'string'
      or jsonb_typeof(item->'candidates') is distinct from 'array'
      or jsonb_array_length(item->'candidates') < 1 then
      raise exception 'Lote de limpeza invalido';
    end if;
    count_items := count_items + jsonb_array_length(item->'candidates');
    if count_items > 50 then raise exception 'Lote de limpeza invalido'; end if;
  end loop;
  delete from public.amigos_historico_compras_lotes where created_at < clock_timestamp() - interval '7 days';
  insert into public.amigos_historico_compras_lotes(slot, cutoff, groups_data)
    values (p_slot, p_cutoff, p_groups) on conflict (slot) do nothing;
  select jsonb_build_object('cutoff', cutoff, 'groups', groups_data) into result
    from public.amigos_historico_compras_lotes where slot = p_slot;
  if result is null then raise exception 'Lote de limpeza nao encontrado'; end if;
  return result;
end;
$$;

create function public.amigos_limpar_historico_compras(
  p_email text, p_generation text, p_candidates jsonb, p_cutoff bigint
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  original jsonb;
  saved jsonb;
  deleted_ids jsonb;
  hidden_ids jsonb := '[]'::jsonb;
  candidate jsonb;
  purchase_id text;
  date_text text;
  purchase_date date;
  date_ms numeric;
  approved_ms numeric;
  matches bigint;
begin
  if p_email is null or p_generation is null or p_cutoff is null or p_cutoff < 0
    or jsonb_typeof(p_candidates) is distinct from 'array'
    or jsonb_array_length(p_candidates) not between 1 and 50 then
    raise exception 'Solicitacao de limpeza invalida';
  end if;
  begin
    select user_data into original from public.amigos_usuarios
      where email = p_email
        and coalesce(nullif(btrim(user_data->>'accountGeneration'), ''), '') = p_generation
      for update nowait;
  exception when lock_not_available then
    return jsonb_build_object('busy', true);
  end;
  if not found then return jsonb_build_object('busy', true); end if;
  deleted_ids := coalesce(original->'deletedPurchaseHistoryIds', '[]'::jsonb);
  if jsonb_typeof(deleted_ids) is distinct from 'array'
    or exists (select 1 from jsonb_array_elements(deleted_ids) value where jsonb_typeof(value) <> 'string')
    or jsonb_typeof(original->'state'->'positionPurchases') is distinct from 'array' then
    raise exception 'Historico administrativo invalido';
  end if;

  for candidate in select value from jsonb_array_elements(p_candidates)
  loop
    purchase_id := candidate->>'id';
    date_text := candidate->>'date';
    if jsonb_typeof(candidate) is distinct from 'object'
      or purchase_id is null or btrim(purchase_id) = '' or length(purchase_id) > 128
      or coalesce(candidate->>'status', '') not in ('aprovado', 'rejeitado')
      or coalesce(candidate->>'source', '') = 'referral_bonus'
      or coalesce(candidate->>'unitValue', '') not in ('5', '10')
      or coalesce(candidate->>'quantity', '') !~ '^[1-9][0-9]*$'
      or date_text is null or date_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or deleted_ids @> jsonb_build_array(purchase_id) then continue; end if;
    begin
      purchase_date := date_text::date;
      if to_char(purchase_date, 'YYYY-MM-DD') <> date_text then continue; end if;
    exception when datetime_field_overflow or invalid_datetime_format then
      continue;
    end;
    date_ms := extract(epoch from ((purchase_date + 1)::timestamp at time zone 'UTC')) * 1000 - 1;
    approved_ms := 0;
    if jsonb_typeof(candidate->'approvedAt') = 'number'
      and candidate->>'approvedAt' ~ '^[0-9]+$'
      and (candidate->>'approvedAt')::numeric between 1 and 9007199254740991 then
      approved_ms := (candidate->>'approvedAt')::numeric;
    end if;
    if greatest(date_ms, approved_ms) >= p_cutoff then continue; end if;
    select count(*) into matches
      from jsonb_array_elements(original->'state'->'positionPurchases') item
      where item->>'id' = purchase_id;
    if matches <> 1 or not exists (
      select 1 from jsonb_array_elements(original->'state'->'positionPurchases') item
      where item = candidate
    ) then continue; end if;
    deleted_ids := deleted_ids || jsonb_build_array(purchase_id);
    hidden_ids := hidden_ids || jsonb_build_array(purchase_id);
  end loop;

  if jsonb_array_length(hidden_ids) > 0 then
    update public.amigos_usuarios
      set user_data = jsonb_set(user_data, '{deletedPurchaseHistoryIds}', deleted_ids, true)
      where email = p_email;
    select user_data into saved from public.amigos_usuarios where email = p_email;
    if saved - 'deletedPurchaseHistoryIds' is distinct from original - 'deletedPurchaseHistoryIds'
      or saved->'deletedPurchaseHistoryIds' is distinct from deleted_ids then
      raise exception 'A limpeza alteraria outros dados da conta';
    end if;
  end if;
  return jsonb_build_object('busy', false, 'deletedIds', deleted_ids, 'hiddenIds', hidden_ids);
end;
$$;

revoke all on function public.amigos_limpar_historico_compras(text, text, jsonb, bigint)
  from public, anon, authenticated;
grant execute on function public.amigos_limpar_historico_compras(text, text, jsonb, bigint) to service_role;
revoke all on function public.amigos_reservar_lote_historico_compras(text, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_reservar_lote_historico_compras(text, bigint, jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
