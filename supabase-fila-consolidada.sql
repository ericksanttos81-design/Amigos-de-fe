-- Execute depois de supabase-ciclo-dez-v2.sql e antes de atualizar o servidor.
-- Compras já aprovadas permanecem na regra anterior.
begin;

create or replace function public.amigos_regra_compra_consolidada()
returns boolean language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    exists (select 1 from pg_catalog.pg_trigger
      where tgrelid = pg_catalog.to_regclass('public.amigos_usuarios')
        and tgname = 'amigos_marcar_fila_consolidada' and not tgisinternal and tgenabled in ('O', 'A'))
    and pg_catalog.to_regprocedure('public.amigos_dois_compradores_posteriores(text,integer,bigint)') is not null
    and pg_catalog.to_regprocedure('public.amigos_aprovar_recompra_consolidada(text,text,bigint,uuid,bigint)') is not null
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)')),
      'p.value->''consolidatedQueue''') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)')),
      'public.amigos_dois_compradores_posteriores(p_email, 5, p_time)') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)')),
      'p.value->''consolidatedQueue''') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)')),
      'public.amigos_dois_compradores_posteriores(p_email, 5, p_time)') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_aprovar_posicao_ciclo_total(text,text,integer,bigint,numeric)')),
      'amigos.consolidated_stage2') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_aprovar_recompra_ciclo_quantidade(text,text,text,integer,bigint,uuid,bigint)')),
      'amigos.consolidated_stage2') > 0,
    false)
$$;

create or replace function public.amigos_dois_compradores_posteriores(
  p_email text, p_unit_value integer, p_approved_at bigint
)
returns boolean language sql stable security invoker set search_path = ''
as $$
  select count(distinct u.email) >= 2
  from public.amigos_usuarios u
  cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
  where u.email <> p_email and p->>'status' = 'aprovado'
    and p->>'source' is distinct from 'referral_bonus'
    and (p->>'unitValue')::integer = p_unit_value
    and (p->>'approvedAt')::bigint > p_approved_at
$$;

create or replace function public.amigos_marcar_fila_consolidada()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  previous_item jsonb;
  next_item jsonb;
  item_index bigint;
begin
  if current_setting('amigos.test_reset', true) = '1' then return new; end if;
  for previous_item in
    select item from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
  loop
    select item, ordinality - 1 into next_item, item_index
    from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb))
      with ordinality as records(item, ordinality)
    where item->>'id' = previous_item->>'id';
    if previous_item->'consolidatedQueue' = 'true'::jsonb then
      if next_item is null or next_item->'consolidatedQueue' is distinct from 'true'::jsonb
        or next_item->'unitValue' is distinct from previous_item->'unitValue'
        or next_item->'quantity' is distinct from previous_item->'quantity' then
        raise exception 'Não é permitido alterar a quantidade da compra consolidada';
      end if;
    elsif next_item->>'status' = 'aprovado' and previous_item->>'status' is distinct from 'aprovado'
      and previous_item->'everApproved' is distinct from 'true'::jsonb
      and previous_item->'referralFirstActivation' is distinct from 'true'::jsonb
      and jsonb_array_length(coalesce(previous_item->'cycleApprovals', '[]'::jsonb)) = 0
      and (next_item->>'unitValue')::integer = 5
      and (next_item->>'quantity')::integer between 1 and 3
      and next_item->>'source' is distinct from 'referral_bonus' then
      new.user_data := jsonb_set(new.user_data,
        array['state', 'positionPurchases', item_index::text, 'consolidatedQueue'], 'true'::jsonb, true);
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists amigos_marcar_fila_consolidada on public.amigos_usuarios;
create trigger amigos_marcar_fila_consolidada before update on public.amigos_usuarios
for each row execute function public.amigos_marcar_fila_consolidada();

create or replace function public.amigos_aprovar_recompra_consolidada(
  p_email text, p_purchase_id text, p_approved_at bigint, p_entry_id uuid, p_entry_time bigint
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  current_data jsonb;
  purchase jsonb;
  existing jsonb;
  result jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then raise exception 'Usuário não encontrado'; end if;
  select item into purchase
  from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) item
  where item->>'id' = p_purchase_id and item->>'status' = 'aprovado';
  if purchase is null or purchase->'consolidatedQueue' is distinct from 'true'::jsonb
    or (purchase->>'unitValue')::integer <> 5 or (purchase->>'quantity')::integer not between 1 and 3
    or (purchase->>'approvedAt')::bigint is distinct from p_approved_at then
    raise exception 'Compra consolidada inválida ou alterada';
  end if;
  select item into existing
  from jsonb_array_elements(coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb)) item
  where item->>'sourceType' = 'purchase' and item->>'sourceId' = p_purchase_id
    and (item->>'sourcePositionIndex')::integer = 0;
  if existing is not null then
    return jsonb_build_object('duplicate', true, 'entry', existing, 'state', current_data->'state');
  end if;
  if exists (
    select 1 from jsonb_array_elements(coalesce(current_data->'state'->'cycleDeletions', '[]'::jsonb)) item
    where item->>'sourceType' = 'purchase' and item->>'sourceId' = p_purchase_id
      and (item->>'positionIndex')::integer = 0 and (item->>'approvedAt')::bigint = p_approved_at
  ) then raise exception 'A posição foi excluída'; end if;
  if not public.amigos_dois_compradores_posteriores(p_email, 5, p_approved_at) then
    raise exception 'Aguarde dois novos compradores na fila';
  end if;
  perform pg_catalog.set_config('amigos.consolidated_stage2', '1', true);
  result := public.amigos_aprovar_posicao_ciclo_sair_fila(
    p_email, p_purchase_id, 0, p_approved_at, (current_data->'state'->>'balance')::numeric);
  if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Posição já processada'; end if;
  result := public.amigos_aprovar_recompra_ciclo_quantidade(
    p_email, 'purchase', p_purchase_id, 0, p_approved_at, p_entry_id, p_entry_time);
  if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Recompra já processada'; end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email;
  return jsonb_build_object('duplicate', false, 'entry', result->'entry', 'state', current_data->'state');
end;
$$;

do $migration$
declare
  signature constant text := 'public.amigos_aprovar_posicao_ciclo_total(text,text,integer,bigint,numeric)';
  definition text;
  old_check constant text := '  unit_value := (purchase->>''unitValue'')::integer;';
  new_check constant text := '  if purchase->''consolidatedQueue'' = ''true''::jsonb
    and current_setting(''amigos.cash_automatic'', true) is distinct from ''1''
    and current_setting(''amigos.consolidated_stage2'', true) is distinct from ''1'' then
    raise exception ''A compra deve ser processada na Etapa 2'';
  end if;
  unit_value := (purchase->>''unitValue'')::integer;';
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Função de ciclo ausente'; end if;
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  if strpos(definition, new_check) = 0 then
    if length(definition) - length(replace(definition, old_check, '')) <> length(old_check) then
      raise exception 'Versão incompatível da aprovação de ciclo';
    end if;
    execute replace(definition, old_check, new_check);
  end if;
end;
$migration$;

do $migration$
declare
  signature constant text := 'public.amigos_aprovar_recompra_ciclo_quantidade(text,text,text,integer,bigint,uuid,bigint)';
  definition text;
  old_check constant text := '  unit_value := (source->>''unitValue'')::integer;';
  new_check constant text := '  if source->''consolidatedQueue'' = ''true''::jsonb
    and current_setting(''amigos.cash_automatic'', true) is distinct from ''1''
    and current_setting(''amigos.consolidated_stage2'', true) is distinct from ''1'' then
    raise exception ''A compra deve ser processada na Etapa 2'';
  end if;
  unit_value := (source->>''unitValue'')::integer;';
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Função de recompra ausente'; end if;
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  if strpos(definition, new_check) = 0 then
    if length(definition) - length(replace(definition, old_check, '')) <> length(old_check) then
      raise exception 'Versão incompatível da recompra';
    end if;
    execute replace(definition, old_check, new_check);
  end if;
end;
$migration$;

-- Mantém os algoritmos automáticos existentes, alterando somente as vagas candidatas
-- e exigindo dois compradores posteriores antes de processar uma compra nova.
do $migration$
declare
  signature text;
  definition text;
  updated text;
  old_slots constant text := 'generate_series(0, (p.value->>''quantity'')::integer - 1)';
  new_slots constant text := 'generate_series(0, case when p.value->''consolidatedQueue'' = ''true''::jsonb then 0 else (p.value->>''quantity'')::integer - 1 end)';
  old_check constant text := '    unit_value := (item->>''unitValue'')::bigint;';
  new_check constant text := '    if item->''consolidatedQueue'' = ''true''::jsonb and not public.amigos_dois_compradores_posteriores(p_email, 5, p_time) then return jsonb_build_object(''status'', ''waiting''); end if;
    unit_value := (item->>''unitValue'')::bigint;';
begin
  foreach signature in array array[
    'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)',
    'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)'
  ] loop
    if pg_catalog.to_regprocedure(signature) is null then raise exception 'Função automática ausente: %', signature; end if;
    definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
    if strpos(definition, new_slots) = 0 then
      if length(definition) - length(replace(definition, old_slots, '')) <> length(old_slots) then
        raise exception 'Versão incompatível da fila automática: %', signature;
      end if;
      definition := replace(definition, old_slots, new_slots);
    end if;
    if strpos(definition, new_check) = 0 then
      -- A primeira ocorrência pertence à compra; a segunda, à Etapa 3.
      if length(definition) - length(replace(definition, old_check, '')) <> 2 * length(old_check)
        or strpos(definition, old_check) >= strpos(definition, 'elsif p_type = ''reentry'' then') then
        raise exception 'Compra automática incompatível: %', signature;
      end if;
      updated := overlay(definition placing new_check from strpos(definition, old_check) for length(old_check));
      definition := updated;
    end if;
    execute definition;
  end loop;
end;
$migration$;

revoke all on function public.amigos_regra_compra_consolidada() from public, anon, authenticated;
revoke all on function public.amigos_dois_compradores_posteriores(text, integer, bigint) from public, anon, authenticated;
revoke all on function public.amigos_marcar_fila_consolidada() from public, anon, authenticated;
revoke all on function public.amigos_aprovar_recompra_consolidada(text, text, bigint, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.amigos_regra_compra_consolidada() to service_role;
grant execute on function public.amigos_dois_compradores_posteriores(text, integer, bigint) to service_role;
grant execute on function public.amigos_aprovar_recompra_consolidada(text, text, bigint, uuid, bigint) to service_role;
commit;
