-- Execute por último, após os scripts existentes de compras, ciclos, Caixa e automático.
-- A separação permanece desativada até a primeira ativação pelo ADM.
-- A ativação é permanente: a reserva começa em zero e usa apenas lançamentos posteriores.
-- O livro de R$ 10 referencia os lançamentos existentes no Caixa Geral, sem duplicá-los.
begin;
alter table public.amigos_caixa_configuracao
  add column if not exists separado_10 boolean not null default false,
  add column if not exists automatico_10 boolean not null default false;

alter table public.amigos_caixa
  add column if not exists cycle_unit_value integer;
alter table public.amigos_caixa drop constraint if exists amigos_caixa_cycle_unit_value_check;
alter table public.amigos_caixa add constraint amigos_caixa_cycle_unit_value_check
  check (cycle_unit_value is null or cycle_unit_value in (5, 10));

create table if not exists public.amigos_caixa_dez_lancamentos (
  cash_id uuid primary key references public.amigos_caixa(id) on delete cascade
);
alter table public.amigos_caixa_dez_lancamentos enable row level security;
revoke all on table public.amigos_caixa_dez_lancamentos from public, anon, authenticated;
grant select, insert, delete on table public.amigos_caixa_dez_lancamentos to service_role;

create or replace function public.amigos_caixa_dez_antes()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  separated boolean;
  general_balance numeric;
  ten_balance numeric;
begin
  select separado_10 into separated from public.amigos_caixa_configuracao where id = true;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  if separated is distinct from true then return new; end if;
  if new.cycle_unit_value = 10 then
    new.description := left(new.description, 280) || ' — Ciclo de R$ 10';
  end if;
  if new.type = 'saida' and current_setting('amigos.cash_automatic', true) = '1' then
    if new.cycle_unit_value = 10 and current_setting('amigos.cash_separated', true) is distinct from '10' then
      raise exception 'O ciclo de R$ 10 exige o automático separado';
    end if;
    if new.cycle_unit_value not in (5, 10) or new.cycle_unit_value is null then
      raise exception 'Origem do lançamento automático não informada';
    end if;
    select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
      into general_balance from public.amigos_caixa;
    select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
      into ten_balance from public.amigos_caixa c
      join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
    if (new.cycle_unit_value = 5 and general_balance - greatest(ten_balance, 0) < new.amount_cents)
       or (new.cycle_unit_value = 10 and least(general_balance, ten_balance) < new.amount_cents) then
      raise exception 'Saldo disponível insuficiente para o ciclo';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.amigos_caixa_dez_depois()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if new.cycle_unit_value = 10 and
      (select separado_10 from public.amigos_caixa_configuracao where id = true) then
    insert into public.amigos_caixa_dez_lancamentos (cash_id) values (new.id);
  end if;
  return new;
end;
$$;

drop trigger if exists amigos_caixa_dez_antes on public.amigos_caixa;
create trigger amigos_caixa_dez_antes before insert on public.amigos_caixa
for each row execute function public.amigos_caixa_dez_antes();
drop trigger if exists amigos_caixa_dez_depois on public.amigos_caixa;
create trigger amigos_caixa_dez_depois after insert on public.amigos_caixa
for each row execute function public.amigos_caixa_dez_depois();

create or replace function public.amigos_caixa_resumo()
returns jsonb language sql security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'totalEntriesCents', coalesce(sum(c.amount_cents) filter (where c.type = 'entrada'), 0)::text,
    'totalExitsCents', coalesce(sum(c.amount_cents) filter (where c.type = 'saida'), 0)::text,
    'tenEntriesCents', coalesce(sum(c.amount_cents) filter (where c.type = 'entrada' and d.cash_id is not null), 0)::text,
    'tenExitsCents', coalesce(sum(c.amount_cents) filter (where c.type = 'saida' and d.cash_id is not null), 0)::text,
    'tenSeparated', (select separado_10 from public.amigos_caixa_configuracao where id = true),
    'tenAutomaticEnabled', (select automatico_10 from public.amigos_caixa_configuracao where id = true)
  ) from public.amigos_caixa c
  left join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
$$;

create or replace function public.amigos_configurar_caixa_dez(p_enabled boolean)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  separated boolean;
begin
  if p_enabled is null then raise exception 'Configuração inválida'; end if;
  select separado_10 into separated from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  if not separated and not p_enabled then raise exception 'Ative a separação primeiro'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  update public.amigos_caixa_configuracao set separado_10 = true, automatico_10 = p_enabled where id = true;
  return jsonb_build_object('tenSeparated', true, 'tenAutomaticEnabled', p_enabled);
end;
$$;

create or replace function public.amigos_aprovar_compra_sem_credito(
  p_email text, p_purchase_id text, p_previous_status text, p_previous_balance jsonb,
  p_new_balance jsonb, p_approved_at bigint, p_entry jsonb
)
returns void language plpgsql security invoker set search_path = ''
as $$
declare
  current_data jsonb;
  current_purchase jsonb;
  purchase_index bigint;
begin
  if p_new_balance is distinct from p_previous_balance then
    raise exception 'A aprovação da compra não pode alterar o saldo';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then raise exception 'Usuário da compra não encontrado'; end if;
  select item, ordinality - 1 into current_purchase, purchase_index
  from jsonb_array_elements(current_data->'state'->'positionPurchases') with ordinality as purchases(item, ordinality)
  where item->>'id' = p_purchase_id;
  if current_purchase is null or coalesce(current_purchase->>'status', 'pendente') <> p_previous_status
     or current_data->'state'->'balance' is distinct from p_previous_balance then
    raise exception 'Compra alterada por outra operação; recarregue o painel';
  end if;
  if ((current_purchase->>'unitValue')::integer in (5, 10)
      and (current_purchase->>'quantity')::bigint > 0
      and (current_purchase->>'unitValue')::bigint * (current_purchase->>'quantity')::bigint * 100
        = (p_entry->>'amount_cents')::bigint) is not true then
    raise exception 'Valor da compra divergente';
  end if;
  current_data := jsonb_set(current_data, array['state', 'positionPurchases', purchase_index::text, 'status'], to_jsonb('aprovado'::text));
  current_data := jsonb_set(current_data, array['state', 'positionPurchases', purchase_index::text, 'approvedAt'], to_jsonb(p_approved_at), true);
  current_data := jsonb_set(current_data, array['state', 'positionPurchases', purchase_index::text, 'balanceCredited'], 'false'::jsonb, true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, purchase_id, cycle_unit_value)
  values ((p_entry->>'id')::uuid, 'entrada', (p_entry->>'amount_cents')::integer,
    p_entry->>'description', (p_entry->>'occurred_at')::timestamptz,
    (p_entry->>'created_at')::timestamptz, p_purchase_id, (current_purchase->>'unitValue')::integer)
  on conflict (purchase_id) where purchase_id is not null do nothing;
end;
$$;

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
begin
  for purchase in select value from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb))
  loop
    select value into previous_purchase from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb))
    where value->>'id' = purchase->>'id';
    if previous_purchase is null then continue; end if;
    old_approvals := coalesce(previous_purchase->'cycleApprovals', '[]'::jsonb);
    for approval in select value from jsonb_array_elements(coalesce(purchase->'cycleApprovals', '[]'::jsonb))
    loop
      if old_approvals @> jsonb_build_array(approval) then continue; end if;
      amount := (purchase->>'unitValue')::bigint * (purchase->>'quantity')::bigint * 100;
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
    amount := (source->>'unitValue')::bigint * coalesce((source->>'quantity')::bigint, 1) * 2 * 100;
    description := left(case when current_setting('amigos.cash_automatic', true) = '1' then 'Automático — ' else '' end ||
      'Etapa 3 — ' || coalesce(nullif(new.name, ''), 'Usuário') || ' (' || new.email || ')', 300);
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
    values (pg_catalog.gen_random_uuid(), 'saida', amount, description, happened_at, happened_at, (entry->>'unitValue')::integer);
  end loop;
  return new;
end;
$$;

create or replace function public.amigos_caixa_separado_passo(
  p_email text, p_type text, p_id text, p_index integer, p_time bigint,
  p_plan_table text, p_plan jsonb, p_cycle integer
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  config record;
  general_balance numeric;
  ten_balance numeric;
  available numeric;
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
  if p_cycle not in (5, 10) or p_cycle is null then raise exception 'Ciclo inválido'; end if;
  select automatico, separado_10, automatico_10 into config
    from public.amigos_caixa_configuracao where id = true for update;
  if not found or config.separado_10 is distinct from true then raise exception 'Caixa de R$ 10 não separado'; end if;
  if (p_cycle = 5 and not config.automatico) or (p_cycle = 10 and not config.automatico_10) then
    return jsonb_build_object('status', 'disabled');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
    into general_balance from public.amigos_caixa;
  select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
    into ten_balance from public.amigos_caixa c join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
  available := case when p_cycle = 5 then general_balance - greatest(ten_balance, 0)
    else least(general_balance, ten_balance) end;

  with candidates as (
    select u.email, 'purchase'::text as kind, p.value->>'id' as id,
      i.position as position, coalesce((p.value->>'approvedAt')::bigint, 0) as approved_at
    from public.amigos_usuarios u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
    cross join lateral generate_series(0, (p.value->>'quantity')::integer - 1) i(position)
    where p.value->>'status' = 'aprovado' and (p.value->>'unitValue')::integer = p_cycle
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
    where (r.value->>'unitValue')::integer = p_cycle
      and r.value->'stage3Approved' is distinct from 'true'::jsonb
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
  perform pg_catalog.set_config('amigos.cash_automatic', '1', true);
  perform pg_catalog.set_config('amigos.cash_separated', p_cycle::text, true);
  if p_type = 'purchase' then
    select value into item from jsonb_array_elements(current_data->'state'->'positionPurchases') where value->>'id' = p_id;
    if item->'balanceCredited' is distinct from 'false'::jsonb
       or coalesce(item->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(p_index) then
      return jsonb_build_object('status', 'attention', 'message', 'A primeira posição já foi aprovada e continua na fila.');
    end if;
    unit_value := (item->>'unitValue')::bigint;
    quantity := (item->>'quantity')::bigint;
    required := unit_value * quantity * 100;
    if available < required then return jsonb_build_object('status', 'insufficient'); end if;
    result := public.amigos_aprovar_posicao_ciclo_sair_fila(
      p_email, p_id, p_index, p_time, (current_data->'state'->>'balance')::numeric
    );
    if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Posição já processada'; end if;
    next_time := greatest((extract(epoch from clock_timestamp()) * 1000)::bigint, p_time + 1);
    perform public.amigos_aprovar_recompra_ciclo_quantidade(
      p_email, 'purchase', p_id, p_index, p_time, pg_catalog.gen_random_uuid(), next_time
    );
  elsif p_type = 'reentry' then
    select value into item from jsonb_array_elements(current_data->'state'->'cycleReentries') where value->>'id' = p_id;
    if item->>'sourceType' = 'purchase' then
      select value into source from jsonb_array_elements(current_data->'state'->'positionPurchases')
        where value->>'id' = item->>'sourceId' and value->>'status' = 'aprovado';
    else
      select value into source from jsonb_array_elements(current_data->'state'->'cycleReentries') where value->>'id' = item->>'sourceId';
    end if;
    if source is null or source->>'unitValue' is distinct from item->>'unitValue' then raise exception 'Origem da recompra inválida'; end if;
    unit_value := (item->>'unitValue')::bigint;
    quantity := coalesce((item->>'quantity')::bigint, 1);
    required := (source->>'unitValue')::bigint * coalesce((source->>'quantity')::bigint, 1) * 2 * 100;
    if available < required then return jsonb_build_object('status', 'insufficient'); end if;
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
    result := public.amigos_aprovar_etapa3_ciclo(
      p_email, p_id, p_time, (current_data->'state'->>'balance')::numeric, required / 100
    );
    if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Etapa 3 já processada'; end if;
    block := jsonb_build_object('active', true, 'id', pg_catalog.gen_random_uuid()::text,
      'sourceType', 'reentry', 'sourceId', p_id, 'positionIndex', 0, 'approvedAt', p_time,
      'unitValue', unit_value, 'quantity', quantity, 'amount', unit_value * quantity);
    perform public.amigos_atualizar_bloqueio_ciclo(p_email, block);
  else raise exception 'Tipo da posição inválido';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email;
  return jsonb_build_object('status', 'processed', 'email', p_email, 'state', current_data->'state');
end;
$$;

do $$
begin
  if pg_catalog.to_regprocedure('public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)') is null then
    alter function public.amigos_caixa_automatico_passo(text, text, text, integer, bigint, text, jsonb)
      rename to amigos_caixa_automatico_passo_legado;
  end if;
end;
$$;

create or replace function public.amigos_caixa_automatico_passo(
  p_email text, p_type text, p_id text, p_index integer, p_time bigint,
  p_plan_table text, p_plan jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare separated boolean;
begin
  select separado_10 into separated from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  if separated then
    return public.amigos_caixa_separado_passo(p_email, p_type, p_id, p_index, p_time, p_plan_table, p_plan, 5);
  end if;
  return public.amigos_caixa_automatico_passo_legado(p_email, p_type, p_id, p_index, p_time, p_plan_table, p_plan);
end;
$$;

revoke all on function public.amigos_caixa_dez_antes() from public, anon, authenticated;
revoke all on function public.amigos_caixa_dez_depois() from public, anon, authenticated;
revoke all on function public.amigos_configurar_caixa_dez(boolean) from public, anon, authenticated;
revoke all on function public.amigos_caixa_separado_passo(text, text, text, integer, bigint, text, jsonb, integer) from public, anon, authenticated;
revoke all on function public.amigos_caixa_automatico_passo_legado(text, text, text, integer, bigint, text, jsonb) from public, anon, authenticated;
revoke all on function public.amigos_caixa_automatico_passo(text, text, text, integer, bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.amigos_configurar_caixa_dez(boolean) to service_role;
grant execute on function public.amigos_caixa_separado_passo(text, text, text, integer, bigint, text, jsonb, integer) to service_role;
grant execute on function public.amigos_caixa_automatico_passo_legado(text, text, text, integer, bigint, text, jsonb) to service_role;
grant execute on function public.amigos_caixa_automatico_passo(text, text, text, integer, bigint, text, jsonb) to service_role;
commit;
