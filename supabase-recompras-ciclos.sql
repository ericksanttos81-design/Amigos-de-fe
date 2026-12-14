-- Execute no Supabase antes de atualizar o servidor.
create or replace function public.amigos_aprovar_recompra_ciclo_quantidade(
  p_email text,
  p_source_type text,
  p_source_id text,
  p_source_position_index integer,
  p_source_approved_at bigint,
  p_entry_id uuid,
  p_approved_at bigint
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  source jsonb;
  entries jsonb;
  existing jsonb;
  new_entry jsonb;
  unit_value integer;
  quantity integer;
  queue_slots integer;
  latest bigint;
  event_time bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then raise exception 'Usuário não encontrado'; end if;
  entries := coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(entries) <> 'array' then raise exception 'Histórico de recompras inválido'; end if;
  if p_source_type = 'purchase' then
    select item into source from jsonb_array_elements(current_data->'state'->'positionPurchases') as item
    where item->>'id' = p_source_id and item->>'status' = 'aprovado';
    quantity := (source->>'quantity')::integer;
    queue_slots := quantity;
  elsif p_source_type = 'reentry' then
    select item into source from jsonb_array_elements(entries) as item where item->>'id' = p_source_id;
    quantity := case when source ? 'quantity' then (source->>'quantity')::integer else 1 end;
    queue_slots := 1;
  else
    raise exception 'Tipo da posição inválido';
  end if;
  unit_value := (source->>'unitValue')::integer;
  if source is null or unit_value is null or unit_value not in (5, 10) or quantity is null or quantity < 1
    or p_source_position_index is null or p_source_position_index < 0 or p_source_position_index >= queue_slots
    or coalesce((source->>'approvedAt')::bigint, 0) is distinct from p_source_approved_at
    or p_entry_id is null or p_approved_at is null or p_approved_at < 1 then
    raise exception 'Posição da fila alterada ou inválida';
  end if;
  select item into existing from jsonb_array_elements(entries) as item
  where item->>'sourceType' = p_source_type and item->>'sourceId' = p_source_id
    and (item->>'sourcePositionIndex')::integer = p_source_position_index;
  if existing is not null then
    return jsonb_build_object('entry', existing, 'reentries', entries, 'duplicate', true);
  end if;

  select coalesce(max(value), 0) into latest from (
    select coalesce((purchase->>'approvedAt')::bigint, 0) as value
    from public.amigos_usuarios as u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) as purchase
    where purchase->>'status' = 'aprovado'
    union all
    select coalesce((entry->>'approvedAt')::bigint, 0)
    from public.amigos_usuarios as u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) as entry
  ) as times;
  event_time := greatest(p_approved_at, latest + 1);
  if event_time > 9007199254740991 then raise exception 'Ordem da fila inválida'; end if;
  new_entry := jsonb_build_object(
    'id', p_entry_id::text, 'sourceType', p_source_type, 'sourceId', p_source_id,
    'sourcePositionIndex', p_source_position_index, 'unitValue', unit_value, 'quantity', quantity,
    'approvedAt', event_time, 'cycleApproved', false
  );
  entries := entries || jsonb_build_array(new_entry);
  current_data := jsonb_set(current_data, '{state,cycleReentries}', entries, true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('entry', new_entry, 'reentries', entries, 'duplicate', false);
end;
$$;

create or replace function public.amigos_aprovar_vaga_recompra_total(
  p_email text,
  p_entry_id text,
  p_approved_at bigint,
  p_previous_balance numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  entries jsonb;
  entry jsonb;
  entry_index bigint;
  current_balance numeric;
  unit_value integer;
  quantity integer;
begin
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then raise exception 'Usuário não encontrado'; end if;
  entries := coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(entries) <> 'array' then raise exception 'Histórico de recompras inválido'; end if;
  select item, ordinality - 1 into entry, entry_index
  from jsonb_array_elements(entries) with ordinality as records(item, ordinality)
  where item->>'id' = p_entry_id;
  if entry is null or (entry->>'approvedAt')::bigint is distinct from p_approved_at
    or jsonb_typeof(entry->'cycleApproved') is distinct from 'boolean' then
    raise exception 'Posição da fila alterada ou inválida';
  end if;
  unit_value := (entry->>'unitValue')::integer;
  quantity := case when entry ? 'quantity' then (entry->>'quantity')::integer else 1 end;
  current_balance := (current_data->'state'->>'balance')::numeric;
  if unit_value is null or unit_value not in (5, 10) or quantity is null or quantity < 1 or current_balance is null
    or current_balance < 0 or current_balance * 100 <> trunc(current_balance * 100) then
    raise exception 'Saldo ou valor da posição inválido';
  end if;
  if entry->'cycleApproved' = 'true'::jsonb then
    return jsonb_build_object('balance', current_balance, 'reentries', entries, 'duplicate', true);
  end if;
  if current_balance is distinct from p_previous_balance then
    raise exception 'Saldo da conta foi alterado; atualize o armazenamento da aplicação';
  end if;
  current_balance := current_balance + unit_value::numeric * quantity;
  entries := jsonb_set(entries, array[entry_index::text, 'cycleApproved'], 'true'::jsonb);
  current_data := jsonb_set(current_data, '{state,balance}', to_jsonb(current_balance));
  current_data := jsonb_set(current_data, '{state,cycleReentries}', entries, true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('balance', current_balance, 'reentries', entries, 'duplicate', false);
end;
$$;

create or replace function public.amigos_aprovar_etapa3_ciclo(
  p_email text,
  p_entry_id text,
  p_approved_at bigint,
  p_previous_balance numeric,
  p_expected_credit numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  entries jsonb;
  entry jsonb;
  source jsonb;
  entry_index bigint;
  current_balance numeric;
  unit_value integer;
  quantity integer;
  source_slots integer;
begin
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then raise exception 'Usuário não encontrado'; end if;
  entries := coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(entries) <> 'array' then raise exception 'Histórico de recompras inválido'; end if;
  select item, ordinality - 1 into entry, entry_index
  from jsonb_array_elements(entries) with ordinality as records(item, ordinality)
  where item->>'id' = p_entry_id;
  if entry is null or (entry->>'approvedAt')::bigint is distinct from p_approved_at
    or (entry ? 'stage3Approved' and jsonb_typeof(entry->'stage3Approved') is distinct from 'boolean') then
    raise exception 'Posição da fila alterada ou inválida';
  end if;
  current_balance := (current_data->'state'->>'balance')::numeric;
  if current_balance is null or current_balance < 0 or current_balance * 100 <> trunc(current_balance * 100) then
    raise exception 'Saldo inválido';
  end if;
  if entry->'stage3Approved' = 'true'::jsonb then
    return jsonb_build_object('balance', current_balance, 'reentries', entries, 'duplicate', true);
  end if;
  if entry->>'sourceType' = 'purchase' then
    select item into source from jsonb_array_elements(current_data->'state'->'positionPurchases') as item
    where item->>'id' = entry->>'sourceId' and item->>'status' = 'aprovado';
    quantity := (source->>'quantity')::integer;
    source_slots := quantity;
  elsif entry->>'sourceType' = 'reentry' then
    select item into source from jsonb_array_elements(entries) as item where item->>'id' = entry->>'sourceId';
    quantity := case when source ? 'quantity' then (source->>'quantity')::integer else 1 end;
    source_slots := 1;
  else
    raise exception 'Tipo da posição de origem inválido';
  end if;
  unit_value := (source->>'unitValue')::integer;
  if source is null or unit_value is null or unit_value not in (5, 10)
    or (entry->>'unitValue')::integer is distinct from unit_value or quantity is null or quantity < 1
    or (entry->>'sourcePositionIndex')::integer is null or (entry->>'sourcePositionIndex')::integer < 0
    or (entry->>'sourcePositionIndex')::integer >= source_slots
    or p_expected_credit is distinct from unit_value::numeric * quantity * 2 then
    raise exception 'Posição de origem ou valor da etapa 3 inválido';
  end if;
  if current_balance is distinct from p_previous_balance then
    raise exception 'Saldo da conta foi alterado; atualize o armazenamento da aplicação';
  end if;
  current_balance := current_balance + unit_value::numeric * quantity * 2;
  entries := jsonb_set(entries, array[entry_index::text, 'stage3Approved'], 'true'::jsonb, true);
  current_data := jsonb_set(current_data, '{state,balance}', to_jsonb(current_balance));
  current_data := jsonb_set(current_data, '{state,cycleReentries}', entries, true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('balance', current_balance, 'reentries', entries, 'duplicate', false);
end;
$$;

create or replace function public.amigos_preservar_recompras_ciclo()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous_entries jsonb := coalesce(old.user_data->'state'->'cycleReentries', '[]'::jsonb);
  next_entries jsonb := coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb);
  previous_entry jsonb;
  next_entry jsonb;
begin
  if pg_catalog.current_setting('amigos.test_reset', true) = '1' then
    return new;
  end if;
  if jsonb_typeof(previous_entries) <> 'array' or jsonb_typeof(next_entries) <> 'array' then
    raise exception 'Histórico de recompras inválido';
  end if;
  for previous_entry in select item from jsonb_array_elements(previous_entries) as item loop
    select item into next_entry from jsonb_array_elements(next_entries) as item
    where item->>'id' = previous_entry->>'id';
    if next_entry is null or (next_entry - 'cycleApproved' - 'stage3Approved') is distinct from (previous_entry - 'cycleApproved' - 'stage3Approved')
      or (previous_entry->'cycleApproved' = 'true'::jsonb and next_entry->'cycleApproved' is distinct from 'true'::jsonb)
      or jsonb_typeof(next_entry->'cycleApproved') is distinct from 'boolean'
      or (next_entry ? 'stage3Approved' and jsonb_typeof(next_entry->'stage3Approved') is distinct from 'boolean')
      or (previous_entry->'stage3Approved' = 'true'::jsonb and next_entry->'stage3Approved' is distinct from 'true'::jsonb) then
      raise exception 'Não é permitido sobrescrever recompras de ciclos';
    end if;
  end loop;
  return new;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_preservar_recompras_ciclo'
      and not tgisinternal
  ) then
    create trigger amigos_preservar_recompras_ciclo
      before update on public.amigos_usuarios
      for each row execute function public.amigos_preservar_recompras_ciclo();
  end if;
end;
$$;

revoke all on function public.amigos_aprovar_recompra_ciclo_quantidade(text, text, text, integer, bigint, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_recompra_ciclo_quantidade(text, text, text, integer, bigint, uuid, bigint)
  to service_role;
revoke all on function public.amigos_aprovar_vaga_recompra_total(text, text, bigint, numeric)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_vaga_recompra_total(text, text, bigint, numeric)
  to service_role;
revoke all on function public.amigos_aprovar_etapa3_ciclo(text, text, bigint, numeric, numeric)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_etapa3_ciclo(text, text, bigint, numeric, numeric)
  to service_role;
revoke all on function public.amigos_preservar_recompras_ciclo()
  from public, anon, authenticated;
