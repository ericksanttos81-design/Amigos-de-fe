-- Execute após supabase-caixa-ciclos.sql e os scripts de compra, recompra e bloqueio.
-- Se o caixa separado já estiver instalado, execute este script e supabase-caixa-dez.sql, nessa ordem, na mesma transação.
grant update on table public.amigos_caixa to service_role;

create or replace function public.amigos_aprovar_compra_desbloquear(
  p_email text, p_purchase_id text, p_previous_status text, p_previous_balance jsonb,
  p_new_balance jsonb, p_approved_at bigint, p_entry jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  current_data jsonb;
  purchase jsonb;
  block jsonb;
  block_result jsonb;
  previous_plan jsonb;
  clear_next_cycle boolean := false;
begin
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  select value into purchase
  from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb))
  where value->>'id' = p_purchase_id;
  block := current_data->'state'->'manualCycleBlock';
  if current_data->'state'->'needsNextCycle' = 'true'::jsonb then
    select value into previous_plan
    from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) with ordinality as purchases(value, ordinal)
    where value->>'id' <> p_purchase_id and value->>'status' = 'aprovado'
      and (value->>'unitValue')::integer in (5, 10) and (value->>'quantity')::integer between 1 and 3
    order by coalesce((value->>'approvedAt')::bigint, 0) desc, ordinal limit 1;
    clear_next_cycle := (purchase->>'unitValue')::integer = coalesce((previous_plan->>'unitValue')::integer, 5)
      and (purchase->>'quantity')::integer = coalesce((previous_plan->>'quantity')::integer, 1);
  end if;
  perform public.amigos_aprovar_compra_sem_credito(
    p_email, p_purchase_id, p_previous_status, p_previous_balance, p_new_balance, p_approved_at, p_entry
  );
  if clear_next_cycle then
    update public.amigos_usuarios
    set user_data = jsonb_set(user_data, '{state,needsNextCycle}', 'false'::jsonb)
    where email = p_email;
  end if;
  if block->'active' = 'true'::jsonb
     and (block->>'unitValue')::integer = (purchase->>'unitValue')::integer
     and (block->>'quantity')::integer = (purchase->>'quantity')::integer
     and (block->>'amount')::bigint = (purchase->>'unitValue')::bigint * (purchase->>'quantity')::bigint then
    block_result := public.amigos_atualizar_bloqueio_ciclo(
      p_email, jsonb_build_object('id', block->>'id', 'active', false)
    );
    block := block_result->'block';
  end if;
  return jsonb_build_object('block', block, 'clearNextCycle', clear_next_cycle);
end;
$$;

create or replace function public.amigos_caixa_automatico_passo(
  p_email text, p_type text, p_id text, p_index integer, p_time bigint,
  p_plan_table text, p_plan jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  enabled boolean;
  balance numeric;
  earliest bigint;
  first_item record;
  current_data jsonb;
  item jsonb;
  source jsonb;
  block jsonb;
  plan jsonb;
  quantity bigint;
  unit_value bigint;
  required numeric;
  result jsonb;
  next_time bigint;
begin
  select automatico into enabled from public.amigos_caixa_configuracao where id = true for update;
  if enabled is distinct from true then return jsonb_build_object('status', 'disabled'); end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
    into balance from public.amigos_caixa;

  with candidates as (
    select u.email, 'purchase'::text as kind, p.value->>'id' as id,
      i.position as position, coalesce((p.value->>'approvedAt')::bigint, 0) as approved_at
    from public.amigos_usuarios u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
    cross join lateral generate_series(0, (p.value->>'quantity')::integer - 1) i(position)
    where p.value->>'status' = 'aprovado' and (p.value->>'unitValue')::integer in (5, 10)
      and not (coalesce(p.value->'cycleDepartures', '[]'::jsonb) @> jsonb_build_array(i.position))
      and not exists (
        select 1 from jsonb_array_elements(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d
        where d->>'sourceType' = 'purchase' and d->>'sourceId' = p.value->>'id'
          and (d->>'positionIndex')::integer = i.position
          and (d->>'approvedAt')::bigint = coalesce((p.value->>'approvedAt')::bigint, 0)
      )
    union all
    select u.email, 'reentry'::text, r.value->>'id', 0,
      (r.value->>'approvedAt')::bigint
    from public.amigos_usuarios u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
    where r.value->'stage3Approved' is distinct from 'true'::jsonb
      and not exists (
        select 1 from jsonb_array_elements(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d
        where d->>'sourceType' = 'reentry' and d->>'sourceId' = r.value->>'id'
          and (d->>'positionIndex')::integer = 0 and (d->>'approvedAt')::bigint = (r.value->>'approvedAt')::bigint
      )
  )
  select c.*, (select count(distinct (d.email, d.kind, d.id)) from candidates d
               where d.approved_at = c.approved_at) as tied
    into first_item from candidates c order by c.approved_at, c.email, c.kind, c.id, c.position limit 1;
  if first_item is null then return jsonb_build_object('status', 'empty'); end if;
  if first_item.tied > 1 then
    return jsonb_build_object('status', 'attention', 'message', 'Há posições com a mesma data de entrada; verifique a ordem da fila.');
  end if;
  if first_item.email is distinct from p_email or first_item.kind is distinct from p_type
     or first_item.id is distinct from p_id or first_item.position is distinct from p_index
     or first_item.approved_at is distinct from p_time then
    return jsonb_build_object('status', 'attention', 'message', 'A fila foi alterada; atualize o servidor antes de continuar.');
  end if;

  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
     or current_data->'state'->'needsNextCycle' = 'true'::jsonb then
    return jsonb_build_object('status', 'attention', 'message', 'O usuário da primeira posição possui outro bloqueio.');
  end if;
  if p_type = 'purchase' then
    select value into item from jsonb_array_elements(current_data->'state'->'positionPurchases')
      where value->>'id' = p_id;
    if item->'balanceCredited' is distinct from 'false'::jsonb
       or coalesce(item->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(p_index) then
      return jsonb_build_object('status', 'attention', 'message', 'A primeira posição já foi aprovada e continua na fila.');
    end if;
    unit_value := (item->>'unitValue')::bigint;
    quantity := (item->>'quantity')::bigint;
    required := unit_value * quantity * 100;
    if balance < required then return jsonb_build_object('status', 'insufficient'); end if;
    perform pg_catalog.set_config('amigos.cash_automatic', '1', true);
    result := public.amigos_aprovar_posicao_ciclo_sair_fila(
      p_email, p_id, p_index, p_time, (current_data->'state'->>'balance')::numeric
    );
    if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Posição já processada'; end if;
    next_time := greatest((extract(epoch from clock_timestamp()) * 1000)::bigint, p_time + 1);
    perform public.amigos_aprovar_recompra_ciclo_quantidade(
      p_email, 'purchase', p_id, p_index, p_time, pg_catalog.gen_random_uuid(), next_time
    );
  elsif p_type = 'reentry' then
    select value into item from jsonb_array_elements(current_data->'state'->'cycleReentries')
      where value->>'id' = p_id;
    if item->>'sourceType' = 'purchase' then
      select value into source from jsonb_array_elements(current_data->'state'->'positionPurchases')
        where value->>'id' = item->>'sourceId' and value->>'status' = 'aprovado';
    else
      select value into source from jsonb_array_elements(current_data->'state'->'cycleReentries')
        where value->>'id' = item->>'sourceId';
    end if;
    if source is null then raise exception 'Origem da recompra não encontrada'; end if;
    unit_value := (item->>'unitValue')::bigint;
    quantity := coalesce((item->>'quantity')::bigint, 1);
    required := (source->>'unitValue')::bigint * coalesce((source->>'quantity')::bigint, 1) * 2 * 100;
    if balance < required then return jsonb_build_object('status', 'insufficient'); end if;
    if unit_value * quantity > 9999999 or p_plan_table not in ('amigos_pix_config', 'amigos_configuracoes')
       or not (
         (unit_value in (5, 10) and quantity between 1 and 3 and
          coalesce(p_plan->>(case when unit_value = 10 and quantity = 1 then 'checkout_url_10' else 'checkout_url' end), '') <> '')
         or (coalesce(p_plan->>'qrCodeSrc', '') <> '' and coalesce(p_plan->>'copyPasteCode', '') <> '')
       )
       or pg_catalog.to_regclass('public.' || p_plan_table) is null then
      return jsonb_build_object('status', 'attention', 'message', 'Configure o Pix da posição antes de processar a etapa 3.');
    end if;
    execute format('lock table public.%I in share row exclusive mode', p_plan_table);
    execute format('select setting_value from public.%I where setting_name = $1', p_plan_table)
      into plan using 'payment_plans';
    plan := coalesce(plan->'paymentPlans', plan->'payment_plans', plan)->(unit_value * quantity)::text;
    if plan->>'qrCodeSrc' is distinct from p_plan->>'qrCodeSrc'
       or plan->>'copyPasteCode' is distinct from p_plan->>'copyPasteCode'
       or plan->>'checkout_url' is distinct from p_plan->>'checkout_url'
       or plan->>'checkout_url_10' is distinct from p_plan->>'checkout_url_10' then
      return jsonb_build_object('status', 'attention', 'message', 'A configuração Pix mudou ou não está disponível no Supabase.');
    end if;
    perform pg_catalog.set_config('amigos.cash_automatic', '1', true);
    result := public.amigos_aprovar_etapa3_ciclo(
      p_email, p_id, p_time, (current_data->'state'->>'balance')::numeric, required / 100
    );
    if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Etapa 3 já processada'; end if;
    block := jsonb_build_object('active', true, 'id', pg_catalog.gen_random_uuid()::text,
      'sourceType', 'reentry', 'sourceId', p_id, 'positionIndex', 0, 'approvedAt', p_time,
      'unitValue', unit_value, 'quantity', quantity, 'amount', unit_value * quantity);
    perform public.amigos_atualizar_bloqueio_ciclo(p_email, block);
  else
    raise exception 'Tipo da posição inválido';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email;
  return jsonb_build_object('status', 'processed', 'email', p_email, 'state', current_data->'state');
end;
$$;

-- Atualiza também a versão legada quando o caixa separado já foi instalado.
do $$
begin
  if pg_catalog.to_regprocedure('public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)') is not null then
    execute replace(
      pg_catalog.pg_get_functiondef('public.amigos_caixa_automatico_passo(text,text,text,integer,bigint,text,jsonb)'::regprocedure),
      'public.amigos_caixa_automatico_passo(',
      'public.amigos_caixa_automatico_passo_legado('
    );
  end if;
end;
$$;

revoke all on function public.amigos_aprovar_compra_desbloquear(text, text, text, jsonb, jsonb, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_compra_desbloquear(text, text, text, jsonb, jsonb, bigint, jsonb)
  to service_role;
revoke all on function public.amigos_caixa_automatico_passo(text, text, text, integer, bigint, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_caixa_automatico_passo(text, text, text, integer, bigint, text, jsonb)
  to service_role;
