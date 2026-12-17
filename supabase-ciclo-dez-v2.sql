-- Execute depois de todos os scripts de ciclos, compras, bônus e supabase-caixa-dez.sql.
-- Não altera saldos ou lançamentos históricos.
begin;

create or replace function public.amigos_preservar_vaga_unica_dez()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  previous_item jsonb;
  next_item jsonb;
begin
  if current_setting('amigos.test_reset', true) = '1' then return new; end if;
  for previous_item in
    select item from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->'singleCycleSlot' = 'true'::jsonb
  loop
    select item into next_item from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->>'id' = previous_item->>'id';
    if next_item is null or next_item->'singleCycleSlot' is distinct from 'true'::jsonb
      or next_item->'unitValue' is distinct from previous_item->'unitValue'
      or next_item->'quantity' is distinct from previous_item->'quantity' then
      raise exception 'Não é permitido sobrescrever a vaga de retorno do ciclo de R$ 10';
    end if;
  end loop;
  for next_item in
    select item from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->'singleCycleSlot' = 'true'::jsonb
  loop
    if (next_item->>'unitValue')::integer is distinct from 10 then raise exception 'Vaga de retorno inválida'; end if;
    if not exists (
      select 1 from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = next_item->>'id' and item->'singleCycleSlot' = 'true'::jsonb
    ) and current_setting('amigos.ten_reentry_write', true) is distinct from '1' then
      raise exception 'A vaga de retorno exige aprovação do pagamento';
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists amigos_preservar_vaga_unica_dez on public.amigos_usuarios;
create trigger amigos_preservar_vaga_unica_dez before update on public.amigos_usuarios
for each row execute function public.amigos_preservar_vaga_unica_dez();

create or replace function public.amigos_caixa_registrar_ciclos()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  purchase jsonb;
  previous_purchase jsonb;
  entry jsonb;
  previous_entry jsonb;
  source jsonb;
  approval jsonb;
  old_approvals jsonb;
  amount bigint;
  description text;
  happened_at timestamptz := clock_timestamp();
  separated boolean;
begin
  select separado_10 into separated from public.amigos_caixa_configuracao where id = true;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  for purchase in select value from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb))
  loop
    select value into previous_purchase from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb))
    where value->>'id' = purchase->>'id';
    if previous_purchase is null then continue; end if;
    old_approvals := coalesce(previous_purchase->'cycleApprovals', '[]'::jsonb);
    for approval in select value from jsonb_array_elements(coalesce(purchase->'cycleApprovals', '[]'::jsonb))
    loop
      if old_approvals @> jsonb_build_array(approval) then continue; end if;
      if separated and (purchase->>'unitValue')::integer = 10 and current_setting('amigos.cycle_ten_v2', true) is distinct from '1' then
        raise exception 'A aprovação de R$ 10 exige a transação do ciclo atualizado';
      end if;
      amount := case when separated and (purchase->>'unitValue')::integer = 10 then 1000
        else (purchase->>'unitValue')::bigint * (purchase->>'quantity')::bigint * 100 end;
      description := left(case when current_setting('amigos.cash_automatic', true) = '1' then 'Automático — ' else '' end ||
        'Etapa 1 — ' || coalesce(nullif(new.name, ''), 'Usuário') || ' (' || new.email || ')', 300);
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values (pg_catalog.gen_random_uuid(), 'saida', amount, description, happened_at, happened_at, (purchase->>'unitValue')::integer);
    end loop;
  end loop;
  for entry in select value from jsonb_array_elements(coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb))
  loop
    select value into previous_entry from jsonb_array_elements(coalesce(old.user_data->'state'->'cycleReentries', '[]'::jsonb))
    where value->>'id' = entry->>'id';
    if previous_entry is null then continue; end if;
    if previous_entry->'cycleApproved' = 'false'::jsonb and entry->'cycleApproved' = 'true'::jsonb then
      if separated and (entry->>'unitValue')::integer = 10 then
        raise exception 'A recompra de R$ 10 deve ser aprovada na Etapa 3';
      end if;
      amount := (entry->>'unitValue')::bigint * coalesce((entry->>'quantity')::bigint, 1) * 100;
      description := left(case when current_setting('amigos.cash_automatic', true) = '1' then 'Automático — ' else '' end ||
        'Etapa 1 — ' || coalesce(nullif(new.name, ''), 'Usuário') || ' (' || new.email || ')', 300);
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values (pg_catalog.gen_random_uuid(), 'saida', amount, description, happened_at, happened_at, (entry->>'unitValue')::integer);
    end if;
    if previous_entry->'stage3Approved' = 'true'::jsonb or entry->'stage3Approved' is distinct from 'true'::jsonb then continue; end if;
    if entry->>'sourceType' = 'purchase' then
      select value into source from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb))
      where value->>'id' = entry->>'sourceId';
    elsif entry->>'sourceType' = 'reentry' then
      select value into source from jsonb_array_elements(coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb))
      where value->>'id' = entry->>'sourceId';
    else raise exception 'Origem da etapa 3 inválida';
    end if;
    if source is null then raise exception 'Origem da etapa 3 não encontrada'; end if;
    if separated and (entry->>'unitValue')::integer = 10 and current_setting('amigos.cycle_ten_v2', true) is distinct from '1' then
      raise exception 'A aprovação de R$ 10 exige a transação do ciclo atualizado';
    end if;
    amount := case when separated and (entry->>'unitValue')::integer = 10 then 2000
      else (source->>'unitValue')::bigint * coalesce((source->>'quantity')::bigint, 1) * 2 * 100 end;
    description := left(case when current_setting('amigos.cash_automatic', true) = '1' then 'Automático — ' else '' end ||
      'Etapa 3 — ' || coalesce(nullif(new.name, ''), 'Usuário') || ' (' || new.email || ')', 300);
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
    values (pg_catalog.gen_random_uuid(), 'saida', amount, description, happened_at, happened_at, (entry->>'unitValue')::integer);
  end loop;
  return new;
end;
$$;

create or replace function public.amigos_caixa_dez_passo_v2(
  p_email text, p_type text, p_id text, p_index integer, p_time bigint,
  p_plan_table text, p_plan jsonb, p_manual boolean
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  config record;
  first_item record;
  current_data jsonb;
  item jsonb;
  source jsonb;
  entries jsonb;
  approvals jsonb;
  departures jsonb;
  plan jsonb;
  item_index bigint;
  quantity bigint;
  balance numeric;
  general_balance numeric;
  ten_balance numeric;
  required bigint;
  latest bigint;
  new_entry jsonb;
  block jsonb;
begin
  if p_manual is null then raise exception 'Modo de processamento inválido'; end if;
  select separado_10, automatico_10 into config from public.amigos_caixa_configuracao where id = true for update;
  if not found or config.separado_10 is distinct from true then raise exception 'Caixa de R$ 10 não separado'; end if;
  if not p_manual and not config.automatico_10 then return jsonb_build_object('status', 'disabled'); end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  with candidates as (
    select u.email, 'purchase'::text as kind, p.value->>'id' as id,
      i.position, coalesce((p.value->>'approvedAt')::bigint, 0) as approved_at
    from public.amigos_usuarios u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
    cross join lateral generate_series(0, case when p.value->'singleCycleSlot' = 'true'::jsonb
      then 0 else (p.value->>'quantity')::integer - 1 end) i(position)
    where p.value->>'status' = 'aprovado' and (p.value->>'unitValue')::integer = 10
      and not (coalesce(p.value->'cycleDepartures', '[]'::jsonb) @> jsonb_build_array(i.position))
      and not exists (
        select 1 from jsonb_array_elements(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d
        where d->>'sourceType' = 'purchase' and d->>'sourceId' = p.value->>'id'
          and (d->>'positionIndex')::integer = i.position
          and (d->>'approvedAt')::bigint = coalesce((p.value->>'approvedAt')::bigint, 0)
      )
    union all
    select u.email, 'reentry'::text, r.value->>'id', 0, (r.value->>'approvedAt')::bigint
    from public.amigos_usuarios u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
    where (r.value->>'unitValue')::integer = 10 and r.value->'stage3Approved' is distinct from 'true'::jsonb
      and not exists (
        select 1 from jsonb_array_elements(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d
        where d->>'sourceType' = 'reentry' and d->>'sourceId' = r.value->>'id'
          and (d->>'positionIndex')::integer = 0 and (d->>'approvedAt')::bigint = (r.value->>'approvedAt')::bigint
      )
  )
  select c.*, (select count(*) from candidates) as total,
    (select count(distinct (d.email, d.kind, d.id)) from candidates d where d.approved_at = c.approved_at) as tied
  into first_item from candidates c order by c.approved_at, c.email, c.kind, c.id, c.position limit 1;
  if first_item is null then return jsonb_build_object('status', 'empty'); end if;
  if first_item.total < 3 then return jsonb_build_object('status', 'waiting'); end if;
  if first_item.tied > 1 then
    return jsonb_build_object('status', 'attention', 'message', 'Há posições com a mesma data de entrada; verifique a ordem da fila.');
  end if;
  if first_item.email is distinct from p_email or first_item.kind is distinct from p_type
     or first_item.id is distinct from p_id or first_item.position is distinct from p_index
     or first_item.approved_at is distinct from p_time then
    return jsonb_build_object('status', 'attention', 'message', 'A posição deve ser a primeira da fila de R$ 10.');
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
     or current_data->'state'->'needsNextCycle' = 'true'::jsonb then
    return jsonb_build_object('status', 'attention', 'message', 'O usuário da primeira posição possui outro bloqueio.');
  end if;
  balance := (current_data->'state'->>'balance')::numeric;
  if balance is null or balance < 0 or balance * 100 <> trunc(balance * 100) then raise exception 'Saldo inválido'; end if;
  select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
    into general_balance from public.amigos_caixa;
  select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
    into ten_balance from public.amigos_caixa c join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
  required := case when p_type = 'purchase' then 1000 when p_type = 'reentry' then 2000 else null end;
  if required is null then raise exception 'Tipo da posição inválido'; end if;
  if least(general_balance, ten_balance) < required then return jsonb_build_object('status', 'insufficient'); end if;
  entries := coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(entries) is distinct from 'array' then raise exception 'Histórico de recompras inválido'; end if;
  if p_type = 'purchase' then
    select value, ordinality - 1 into item, item_index
    from jsonb_array_elements(current_data->'state'->'positionPurchases') with ordinality as records(value, ordinality)
    where value->>'id' = p_id and value->>'status' = 'aprovado';
    if item is null or item->'balanceCredited' is distinct from 'false'::jsonb
       or coalesce(item->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(p_index) then
      return jsonb_build_object('status', 'attention', 'message', 'A primeira posição já foi aprovada e continua na fila.');
    end if;
    quantity := (item->>'quantity')::bigint;
    if quantity is null or quantity < 1 then raise exception 'Quantidade inválida'; end if;
    approvals := coalesce(item->'cycleApprovals', '[]'::jsonb) || jsonb_build_array(p_index);
    departures := coalesce(item->'cycleDepartures', '[]'::jsonb) || jsonb_build_array(p_index);
    current_data := jsonb_set(current_data, array['state', 'positionPurchases', item_index::text, 'cycleApprovals'], approvals, true);
    current_data := jsonb_set(current_data, array['state', 'positionPurchases', item_index::text, 'cycleDepartures'], departures, true);
    if not exists (select 1 from jsonb_array_elements(entries) r where r->>'sourceType' = 'purchase'
      and r->>'sourceId' = p_id and (r->>'sourcePositionIndex')::integer = p_index) then
      select coalesce(max(value), 0) into latest from (
        select coalesce((p->>'approvedAt')::bigint, 0) as value from public.amigos_usuarios u
        cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
        where p->>'status' = 'aprovado'
        union all
        select coalesce((r->>'approvedAt')::bigint, 0) from public.amigos_usuarios u
        cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
      ) times;
      latest := greatest((extract(epoch from clock_timestamp()) * 1000)::bigint, latest + 1);
      if latest > 9007199254740991 then raise exception 'Ordem da fila inválida'; end if;
      new_entry := jsonb_build_object('id', pg_catalog.gen_random_uuid()::text, 'sourceType', 'purchase',
        'sourceId', p_id, 'sourcePositionIndex', p_index, 'unitValue', 10, 'quantity', quantity,
        'approvedAt', latest, 'cycleApproved', false);
      current_data := jsonb_set(current_data, '{state,cycleReentries}', entries || jsonb_build_array(new_entry), true);
    end if;
  else
    select value, ordinality - 1 into item, item_index
    from jsonb_array_elements(entries) with ordinality as records(value, ordinality) where value->>'id' = p_id;
    if item is null or item->'stage3Approved' = 'true'::jsonb then raise exception 'Recompra inválida'; end if;
    if item->>'sourceType' = 'purchase' then
      select value into source from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb))
      where value->>'id' = item->>'sourceId' and value->>'status' = 'aprovado';
    elsif item->>'sourceType' = 'reentry' then
      select value into source from jsonb_array_elements(entries) where value->>'id' = item->>'sourceId';
    end if;
    if source is null or (source->>'unitValue')::integer is distinct from 10 then raise exception 'Origem inválida'; end if;
    quantity := coalesce((item->>'quantity')::bigint, 1);
    if quantity < 1 or quantity * 10 > 9999999 then raise exception 'Quantidade inválida'; end if;
    if not p_manual then
      if p_plan_table not in ('amigos_pix_config', 'amigos_configuracoes')
        or coalesce(p_plan->>'qrCodeSrc', '') = '' or coalesce(p_plan->>'copyPasteCode', '') = ''
        or pg_catalog.to_regclass('public.' || p_plan_table) is null then
        return jsonb_build_object('status', 'attention', 'message', 'Configure o Pix da posição antes de processar a Etapa 3.');
      end if;
      execute format('lock table public.%I in share row exclusive mode', p_plan_table);
      execute format('select setting_value from public.%I where setting_name = $1', p_plan_table)
        into plan using 'payment_plans';
      plan := coalesce(plan->'paymentPlans', plan->'payment_plans', plan)->(10 * quantity)::text;
      if plan->>'qrCodeSrc' is distinct from p_plan->>'qrCodeSrc'
         or plan->>'copyPasteCode' is distinct from p_plan->>'copyPasteCode' then
        return jsonb_build_object('status', 'attention', 'message', 'A configuração Pix mudou ou não está disponível.');
      end if;
    end if;
    entries := jsonb_set(entries, array[item_index::text, 'stage3Approved'], 'true'::jsonb, true);
    current_data := jsonb_set(current_data, '{state,cycleReentries}', entries, true);
  end if;
  current_data := jsonb_set(current_data, '{state,balance}', to_jsonb(balance + required / 100.0));
  perform pg_catalog.set_config('amigos.cash_automatic', '1', true);
  perform pg_catalog.set_config('amigos.cash_separated', '10', true);
  perform pg_catalog.set_config('amigos.cycle_ten_v2', '1', true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  if p_type = 'reentry' and not p_manual then
    block := jsonb_build_object('active', true, 'id', pg_catalog.gen_random_uuid()::text,
      'sourceType', 'reentry', 'sourceId', p_id, 'positionIndex', 0, 'approvedAt', p_time,
      'unitValue', 10, 'quantity', quantity, 'amount', 10 * quantity);
    perform public.amigos_atualizar_bloqueio_ciclo(p_email, block);
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email;
  return jsonb_build_object('status', 'processed', 'email', p_email, 'state', current_data->'state');
end;
$$;

create or replace function public.amigos_aprovar_compra_desbloquear(
  p_email text, p_purchase_id text, p_previous_status text, p_previous_balance jsonb,
  p_new_balance jsonb, p_approved_at bigint, p_entry jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  current_data jsonb;
  purchase jsonb;
  purchase_index bigint;
  block jsonb;
  block_result jsonb;
  deletion_result jsonb;
  previous_plan jsonb;
  clear_next_cycle boolean := false;
begin
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  select value into purchase from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb))
  where value->>'id' = p_purchase_id;
  block := current_data->'state'->'manualCycleBlock';
  if current_data->'state'->'needsNextCycle' = 'true'::jsonb then
    select value into previous_plan
    from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) with ordinality as purchases(value, ordinal)
    where value->>'id' <> p_purchase_id and value->>'status' = 'aprovado'
      and value->>'source' is distinct from 'referral_bonus'
      and (value->>'unitValue')::integer in (5, 10) and (value->>'quantity')::integer between 1 and 3
    order by coalesce((value->>'approvedAt')::bigint, 0) desc, ordinal limit 1;
    clear_next_cycle := (purchase->>'unitValue')::integer = coalesce((previous_plan->>'unitValue')::integer, 5)
      and (purchase->>'quantity')::integer = coalesce((previous_plan->>'quantity')::integer, 1);
  end if;
  perform public.amigos_aprovar_compra_sem_credito(
    p_email, p_purchase_id, p_previous_status, p_previous_balance, p_new_balance, p_approved_at, p_entry
  );
  if clear_next_cycle then
    update public.amigos_usuarios set user_data = jsonb_set(user_data, '{state,needsNextCycle}', 'false'::jsonb)
    where email = p_email;
  end if;
  if block->'active' = 'true'::jsonb
     and (block->>'unitValue')::integer = (purchase->>'unitValue')::integer
     and (block->>'quantity')::integer = (purchase->>'quantity')::integer
     and (block->>'amount')::bigint = (purchase->>'unitValue')::bigint * (purchase->>'quantity')::bigint then
    block_result := public.amigos_atualizar_bloqueio_ciclo(
      p_email, jsonb_build_object('id', block->>'id', 'active', false));
    block := block_result->'block';
    if (purchase->>'unitValue')::integer = 10 then
      deletion_result := public.amigos_excluir_posicao_ciclo(p_email, block->>'sourceType', block->>'sourceId',
        (block->>'positionIndex')::integer, (block->>'approvedAt')::bigint);
      select user_data into current_data from public.amigos_usuarios where email = p_email for update;
      select ordinality - 1 into purchase_index
      from jsonb_array_elements(current_data->'state'->'positionPurchases') with ordinality as records(value, ordinality)
      where value->>'id' = p_purchase_id;
      current_data := jsonb_set(current_data, array['state', 'positionPurchases', purchase_index::text, 'singleCycleSlot'], 'true'::jsonb, true);
      perform pg_catalog.set_config('amigos.ten_reentry_write', '1', true);
      update public.amigos_usuarios set user_data = current_data where email = p_email;
    end if;
  end if;
  return jsonb_build_object('block', block, 'clearNextCycle', clear_next_cycle)
    || case when deletion_result is null then '{}'::jsonb
      else jsonb_build_object('cycleDeletions', deletion_result->'deletions') end;
end;
$$;

revoke all on function public.amigos_caixa_dez_passo_v2(text, text, text, integer, bigint, text, jsonb, boolean)
  from public, anon, authenticated;
revoke all on function public.amigos_preservar_vaga_unica_dez() from public, anon, authenticated;
grant execute on function public.amigos_caixa_dez_passo_v2(text, text, text, integer, bigint, text, jsonb, boolean)
  to service_role;
commit;
