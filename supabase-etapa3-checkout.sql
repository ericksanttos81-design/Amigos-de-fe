-- Execute após supabase-fila-consolidada.sql e antes de atualizar o servidor.
begin;

create or replace function public.amigos_preservar_checkout_etapa3()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  previous_item jsonb;
  next_item jsonb;
  block jsonb := old.user_data->'state'->'manualCycleBlock';
begin
  if current_setting('amigos.test_reset', true) = '1' then return new; end if;
  for previous_item in
    select item from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item ? 'cycleUnlockBlockId'
  loop
    select item into next_item from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = previous_item->>'id';
    if next_item is null
      or next_item->'cycleUnlockBlockId' is distinct from previous_item->'cycleUnlockBlockId'
      or next_item->'paymentQuantity' is distinct from previous_item->'paymentQuantity'
      or next_item->'unitValue' is distinct from previous_item->'unitValue'
      or next_item->'quantity' is distinct from previous_item->'quantity'
      or (previous_item->>'status' in ('aprovado', 'rejeitado')
        and next_item->>'status' is distinct from previous_item->>'status') then
      raise exception 'Não é permitido sobrescrever a solicitação de desbloqueio';
    end if;
  end loop;
  for next_item in
    select item from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item ? 'cycleUnlockBlockId'
  loop
    if next_item->>'cycleUnlockBlockId' not like 'stage3:%'
      or (next_item->>'unitValue')::integer is distinct from 5
      or (next_item->>'quantity')::integer is distinct from 1
      or (next_item->>'paymentQuantity')::integer not between 1 and 3
      or next_item->>'status' not in ('pendente', 'aprovado', 'rejeitado') then
      raise exception 'Solicitação de desbloqueio inválida';
    end if;
    if not exists (
      select 1 from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = next_item->>'id'
    ) and (block->'active' is distinct from 'true'::jsonb
      or block->>'id' is distinct from next_item->>'cycleUnlockBlockId'
      or (block->>'quantity')::integer is distinct from (next_item->>'paymentQuantity')::integer
      or next_item->>'status' is distinct from 'pendente') then
      raise exception 'Bloqueio da solicitação foi alterado';
    end if;
    if next_item->>'status' = 'pendente' and (
      select count(*) from jsonb_array_elements(new.user_data->'state'->'positionPurchases') item
      where item->>'cycleUnlockBlockId' = next_item->>'cycleUnlockBlockId' and item->>'status' = 'pendente'
    ) > 1 then raise exception 'Já existe solicitação pendente para este bloqueio'; end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists amigos_preservar_checkout_etapa3 on public.amigos_usuarios;
create trigger amigos_preservar_checkout_etapa3 before update on public.amigos_usuarios
for each row execute function public.amigos_preservar_checkout_etapa3();

create or replace function public.amigos_etapa3_consolidada_automatica(
  p_email text, p_entry_id text, p_approved_at bigint, p_block_id text,
  p_plan_table text, p_plan jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  config record;
  data jsonb;
  entry jsonb;
  source jsonb;
  plan jsonb;
  balance numeric;
  reserve numeric;
  quantity integer;
  required bigint;
  result jsonb;
begin
  select automatico, separado_10 into config from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  if not config.automatico then return jsonb_build_object('status', 'disabled'); end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  select user_data into data from public.amigos_usuarios where email = p_email for update;
  select item into entry from jsonb_array_elements(coalesce(data->'state'->'cycleReentries', '[]'::jsonb)) item
    where item->>'id' = p_entry_id;
  if entry is null or (entry->>'approvedAt')::bigint is distinct from p_approved_at then
    raise exception 'Recompra alterada';
  end if;
  if entry->'stage3Approved' = 'true'::jsonb then
    return jsonb_build_object('status', 'attention', 'message', 'Etapa 3 já processada');
  end if;
  if data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
     or data->'state'->'needsNextCycle' = 'true'::jsonb then
    return jsonb_build_object('status', 'attention', 'message', 'O usuário possui outro bloqueio');
  end if;
  if exists (select 1 from jsonb_array_elements(coalesce(data->'state'->'cycleDeletions', '[]'::jsonb)) d
    where d->>'sourceType' = 'reentry' and d->>'sourceId' = p_entry_id
      and (d->>'positionIndex')::integer = 0 and (d->>'approvedAt')::bigint = p_approved_at) then
    raise exception 'Recompra excluída';
  end if;
  select item into source from jsonb_array_elements(coalesce(data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->>'id' = entry->>'sourceId' and item->>'status' = 'aprovado';
  quantity := (source->>'quantity')::integer;
  if entry->>'sourceType' is distinct from 'purchase'
    or (entry->>'sourcePositionIndex')::integer is distinct from 0
    or source->'consolidatedQueue' is distinct from 'true'::jsonb
    or (source->>'unitValue')::integer is distinct from 5
    or (entry->>'unitValue')::integer is distinct from 5
    or quantity not between 1 and 3 or quantity is null
    or (entry->>'quantity')::integer is distinct from quantity
    or p_block_id is null or p_block_id not like 'stage3:%' then
    raise exception 'Recompra consolidada inválida';
  end if;
  required := 1000 * quantity;
  select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
    into balance from public.amigos_caixa;
  if config.separado_10 then
    select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
      into reserve from public.amigos_caixa c join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
    balance := balance - greatest(reserve, 0);
  end if;
  if balance < required then return jsonb_build_object('status', 'insufficient'); end if;
  if p_plan_table not in ('amigos_pix_config', 'amigos_configuracoes')
    or pg_catalog.to_regclass('public.' || p_plan_table) is null
    or coalesce(p_plan->>'checkout_url', '') !~ '^https?://' then
    return jsonb_build_object('status', 'attention', 'message', 'Configure o checkout da etapa 3');
  end if;
  execute format('lock table public.%I in share row exclusive mode', p_plan_table);
  execute format('select setting_value from public.%I where setting_name = $1', p_plan_table)
    into plan using 'payment_plans';
  plan := coalesce(plan->'paymentPlans', plan->'payment_plans', plan)->(5 * quantity)::text;
  if plan->>'checkout_url' is distinct from p_plan->>'checkout_url' then
    return jsonb_build_object('status', 'attention', 'message', 'A configuração do checkout foi alterada');
  end if;
  perform pg_catalog.set_config('amigos.cash_automatic', '1', true);
  result := public.amigos_aprovar_etapa3_ciclo(
    p_email, p_entry_id, p_approved_at, (data->'state'->>'balance')::numeric, required::numeric / 100);
  if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Etapa 3 já processada'; end if;
  perform public.amigos_atualizar_bloqueio_ciclo(p_email, jsonb_build_object(
    'active', true, 'id', p_block_id, 'sourceType', 'reentry', 'sourceId', p_entry_id,
    'positionIndex', 0, 'approvedAt', p_approved_at, 'unitValue', 5,
    'quantity', quantity, 'amount', 5 * quantity));
  select user_data into data from public.amigos_usuarios where email = p_email;
  return jsonb_build_object('status', 'processed', 'email', p_email, 'state', data->'state');
end;
$$;

-- A solicitação registra o valor pago separadamente da única vaga do novo ciclo.
do $migration$
declare
  definition text;
  original constant text := '  if ((current_purchase->>''unitValue'')::integer in (5, 10)';
  replacement constant text := '  if current_purchase ? ''cycleUnlockBlockId'' or current_purchase ? ''paymentQuantity'' then
    if current_purchase->>''cycleUnlockBlockId'' is distinct from current_data->''state''->''manualCycleBlock''->>''id''
      or current_data->''state''->''manualCycleBlock''->''active'' is distinct from ''true''::jsonb
      or current_purchase->>''cycleUnlockBlockId'' not like ''stage3:%''
      or (current_purchase->>''unitValue'')::integer is distinct from 5
      or (current_purchase->>''quantity'')::integer is distinct from 1
      or (current_purchase->>''paymentQuantity'')::integer is distinct from (current_data->''state''->''manualCycleBlock''->>''quantity'')::integer then
      raise exception ''Solicitação de desbloqueio inválida'';
    end if;
  end if;
  if ((current_purchase->>''unitValue'')::integer in (5, 10)';
  old_amount constant text := '(current_purchase->>''unitValue'')::bigint * (current_purchase->>''quantity'')::bigint * 100';
  new_amount constant text := '(current_purchase->>''unitValue'')::bigint * coalesce((current_purchase->>''paymentQuantity'')::bigint, (current_purchase->>''quantity'')::bigint) * 100';
begin
  definition := pg_catalog.pg_get_functiondef('public.amigos_aprovar_compra_sem_credito(text,text,text,jsonb,jsonb,bigint,jsonb)'::regprocedure);
  if strpos(definition, replacement) = 0 then
    if strpos(definition, original) = 0 or strpos(definition, old_amount) = 0 then
      raise exception 'Versão incompatível da aprovação de compra';
    end if;
    definition := replace(replace(definition, original, replacement), old_amount, new_amount);
    execute definition;
  end if;
end;
$migration$;

do $migration$
declare
  definition text;
  original constant text := '     and (block->>''quantity'')::integer = (purchase->>''quantity'')::integer
     and (block->>''amount'')::bigint = (purchase->>''unitValue'')::bigint * (purchase->>''quantity'')::bigint then';
  replacement constant text := '     and (block->>''quantity'')::integer = coalesce((purchase->>''paymentQuantity'')::integer, (purchase->>''quantity'')::integer)
     and (block->>''amount'')::bigint = (purchase->>''unitValue'')::bigint * coalesce((purchase->>''paymentQuantity'')::integer, (purchase->>''quantity'')::integer)
     and (case when block->>''id'' like ''stage3:%'' then purchase->>''cycleUnlockBlockId'' = block->>''id''
       else purchase->>''cycleUnlockBlockId'' is null end) then';
begin
  definition := pg_catalog.pg_get_functiondef('public.amigos_aprovar_compra_desbloquear(text,text,text,jsonb,jsonb,bigint,jsonb)'::regprocedure);
  if strpos(definition, replacement) = 0 then
    if strpos(definition, original) = 0 then raise exception 'Versão incompatível do desbloqueio'; end if;
    execute replace(definition, original, replacement);
  end if;
end;
$migration$;

-- A exclusão conserva o histórico financeiro, mas remove a vaga da fila permanentemente.
do $migration$
declare
  definition text;
  start_at integer;
  end_at integer;
begin
  definition := pg_catalog.pg_get_functiondef('public.amigos_excluir_posicao_ciclo(text,text,text,integer,bigint)'::regprocedure);
  start_at := strpos(definition, '  select item into linked from jsonb_array_elements(entries) as item');
  end_at := strpos(definition, '  deletions := deletions || jsonb_build_array(deletion);');
  if start_at > 0 then
    if end_at <= start_at then raise exception 'Versão incompatível da exclusão'; end if;
    definition := overlay(definition placing '' from start_at for end_at - start_at);
    execute definition;
  elsif end_at = 0 then
    raise exception 'Versão incompatível da exclusão';
  end if;
end;
$migration$;

-- A etapa 3 consolidada é processada separadamente sem impedir outras compras da fila.
do $migration$
declare
  signature text;
  definition text;
  original constant text := 'r.value->''stage3Approved'' is distinct from ''true''::jsonb';
  replacement constant text := 'r.value->''stage3Approved'' is distinct from ''true''::jsonb
      and not exists (
        select 1 from jsonb_array_elements(coalesce(u.user_data->''state''->''positionPurchases'', ''[]''::jsonb)) as purchased(item)
        where r.value->>''sourceType'' = ''purchase'' and purchased.item->>''id'' = r.value->>''sourceId''
          and purchased.item->''consolidatedQueue'' = ''true''::jsonb
      )';
begin
  foreach signature in array array[
    'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)',
    'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)'
  ] loop
    definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
    if definition is null then raise exception 'Função automática ausente: %', signature; end if;
    if strpos(definition, replacement) = 0 then
      if length(definition) - length(replace(definition, original, '')) <> length(original) then
        raise exception 'Versão incompatível da fila automática: %', signature;
      end if;
      execute replace(definition, original, replacement);
    end if;
  end loop;
end;
$migration$;

create or replace function public.amigos_regra_etapa3_checkout()
returns boolean language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    pg_catalog.to_regprocedure('public.amigos_etapa3_consolidada_automatica(text,text,bigint,text,text,jsonb)') is not null
    and exists (select 1 from pg_catalog.pg_trigger
      where tgrelid = pg_catalog.to_regclass('public.amigos_usuarios')
        and tgname = 'amigos_preservar_checkout_etapa3' and not tgisinternal and tgenabled in ('O', 'A'))
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_aprovar_compra_sem_credito(text,text,text,jsonb,jsonb,bigint,jsonb)')), 'cycleUnlockBlockId') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_aprovar_compra_desbloquear(text,text,text,jsonb,jsonb,bigint,jsonb)')), 'paymentQuantity') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)')),
      'purchased.item->''consolidatedQueue''') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)')),
      'purchased.item->''consolidatedQueue''') > 0,
    false)
$$;

revoke all on function public.amigos_etapa3_consolidada_automatica(text,text,bigint,text,text,jsonb)
  from public, anon, authenticated;
revoke all on function public.amigos_preservar_checkout_etapa3() from public, anon, authenticated;
revoke all on function public.amigos_regra_etapa3_checkout() from public, anon, authenticated;
grant execute on function public.amigos_etapa3_consolidada_automatica(text,text,bigint,text,text,jsonb) to service_role;
grant execute on function public.amigos_regra_etapa3_checkout() to service_role;
commit;
