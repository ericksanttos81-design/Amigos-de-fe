-- Revise antes de executar, com todos os servidores da aplicação parados.
-- Requer supabase-fila-inicial-manual.sql e as migrações anteriores de caixa e ciclos.
-- Nenhuma posição histórica é reclassificada automaticamente.
-- O lançamento da Etapa 2 inclui a reserva anteriormente vinculada; não a debite duas vezes.
-- Reinicie somente uma instância do servidor atualizado após executar as migrações.
-- No SQL Editor, execute o arquivo inteiro, sem selecionar apenas parte da transação.
start transaction;

create or replace function public.amigos_retro_manual_reserva_total()
returns numeric language plpgsql stable security invoker set search_path = ''
as $$
declare
  item jsonb;
  quantity numeric;
  total numeric := 0;
begin
  for item in
    select entries.value
    from public.amigos_usuarios u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) as entries(value)
    where entries.value->'manualRetro' = 'true'::jsonb
      and entries.value->'stage3Approved' is distinct from 'true'::jsonb
  loop
    quantity := (item->>'quantity')::numeric;
    if item->>'unitValue' is distinct from '5' or item->>'sourceType' is distinct from 'purchase'
      or (item->>'sourcePositionIndex')::integer is distinct from 0
      or quantity is null or quantity not between 1 and 3 or quantity <> trunc(quantity) then
      raise exception 'Reserva de retroalimentação inválida';
    end if;
    total := total + quantity * 500;
  end loop;
  return total;
end;
$$;

create or replace function public.amigos_retro_manual_proteger_caixa()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  reserved numeric;
  cash_balance numeric;
  ten_balance numeric := 0;
  separated boolean;
begin
  if new.type <> 'saida' or pg_catalog.current_setting('amigos.test_reset', true) = '1' then
    return new;
  end if;
  if not pg_catalog.pg_try_advisory_xact_lock(887562450001::bigint) then
    raise exception 'Caixa em processamento; tente novamente' using errcode = '55P03';
  end if;
  lock table public.amigos_usuarios in share mode;
  reserved := public.amigos_retro_manual_reserva_total();
  if reserved > 0 then
    select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
      into cash_balance from public.amigos_caixa;
    select separado_10 into separated from public.amigos_caixa_configuracao where id = true;
    if not found then raise exception 'Configuração do caixa não encontrada'; end if;
    if separated then
      select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
        into ten_balance from public.amigos_caixa c join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
      if new.cycle_unit_value = 10 then ten_balance := ten_balance - new.amount_cents; end if;
    end if;
    if cash_balance - new.amount_cents < reserved + greatest(ten_balance, 0) then
      raise exception 'A saída consumiria a reserva da retroalimentação';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.amigos_retro_manual_proteger_estado()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  old_item jsonb;
  new_item jsonb;
  previous_entries jsonb;
  next_entries jsonb;
begin
  if pg_catalog.current_setting('amigos.test_reset', true) = '1' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  previous_entries := coalesce(old.user_data->'state'->'cycleReentries', '[]'::jsonb);
  if tg_op = 'DELETE' then
    if exists (select 1 from jsonb_array_elements(previous_entries) item
      where item->'manualRetro' = 'true'::jsonb
        and item->'stage3Approved' is distinct from 'true'::jsonb) then
      raise exception 'Conclua ou revise a retroalimentação pendente antes de excluir a conta';
    end if;
    return old;
  end if;
  next_entries := coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(previous_entries) is distinct from 'array'
     or jsonb_typeof(next_entries) is distinct from 'array' then
    raise exception 'Histórico de recompras inválido';
  end if;
  if pg_catalog.current_setting('amigos.retro_manual', true) = '1' then return new; end if;
  for old_item in
    select item from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->>'unitValue' = '5'
  loop
    select item into new_item from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = old_item->>'id';
    if new_item is not null and
       (coalesce(new_item->'cycleApprovals', '[]'::jsonb) is distinct from coalesce(old_item->'cycleApprovals', '[]'::jsonb)
        or coalesce(new_item->'cycleDepartures', '[]'::jsonb) is distinct from coalesce(old_item->'cycleDepartures', '[]'::jsonb)) then
      raise exception 'A posição de R$ 5 exige a aprovação manual';
    end if;
  end loop;
  for old_item in select item from jsonb_array_elements(previous_entries) item where item->>'unitValue' = '5'
  loop
    select item into new_item from jsonb_array_elements(next_entries) item where item->>'id' = old_item->>'id';
    if new_item is null or new_item->'cycleApproved' is distinct from old_item->'cycleApproved'
      or new_item->'stage3Approved' is distinct from old_item->'stage3Approved'
      or new_item->'manualRetro' is distinct from old_item->'manualRetro'
      or (old_item->'manualRetro' = 'true'::jsonb and new_item is distinct from old_item) then
      raise exception 'A recompra de R$ 5 exige a aprovação manual';
    end if;
    if old_item->'manualRetro' = 'true'::jsonb and old_item->'stage3Approved' is distinct from 'true'::jsonb then
      select item into new_item
      from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = old_item->>'sourceId';
      if new_item is null or new_item->>'status' is distinct from 'aprovado'
        or new_item->>'unitValue' is distinct from '5'
        or new_item->'quantity' is distinct from old_item->'quantity' then
        raise exception 'Não é permitido alterar a origem de uma reserva pendente';
      end if;
    end if;
  end loop;
  if exists (
    select 1 from jsonb_array_elements(next_entries) item
    where item->>'unitValue' = '5' and not exists (
      select 1 from jsonb_array_elements(previous_entries) previous where previous->>'id' = item->>'id'
    )
  ) then raise exception 'A recompra de R$ 5 exige a aprovação manual'; end if;
  return new;
end;
$$;

do $migration$
begin
  if public.amigos_regra_fila_inicial_manual() is distinct from true then
    raise exception 'A migração da fila inicial manual é necessária';
  end if;
  -- Gatilhos obrigatórios, habilitados para operações normais (O ou A):
  -- create trigger amigos_caixa_registrar_ciclos after update on public.amigos_usuarios
  --   for each row execute function public.amigos_caixa_registrar_ciclos();
  -- create trigger amigos_retroalimentacao_5050 before update on public.amigos_usuarios
  --   for each row execute function public.amigos_retroalimentacao_5050();
  if not exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_caixa_registrar_ciclos' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 17 and tgfoid = pg_catalog.to_regprocedure('public.amigos_caixa_registrar_ciclos()')) then
    raise exception 'Gatilho amigos_caixa_registrar_ciclos ausente ou incompatível; confira a definição acima';
  end if;
  if not exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_retroalimentacao_5050' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 19 and tgfoid = pg_catalog.to_regprocedure('public.amigos_retroalimentacao_5050()')) then
    raise exception 'Gatilho amigos_retroalimentacao_5050 ausente ou incompatível; confira a definição acima';
  end if;
  if strpos(pg_catalog.pg_get_functiondef('public.amigos_caixa_registrar_ciclos()'::regprocedure),
      '(purchase->>''unitValue'')::bigint * (purchase->>''quantity'')::bigint * 100') = 0
    or strpos(pg_catalog.pg_get_functiondef('public.amigos_caixa_registrar_ciclos()'::regprocedure),
      '(source->>''unitValue'')::bigint * coalesce((source->>''quantity'')::bigint, 1) * 2 * 100') = 0
    or strpos(pg_catalog.pg_get_functiondef('public.amigos_caixa_registrar_ciclos()'::regprocedure),
      'amigos.cycle_ten_v2') = 0 then
    raise exception 'Versão incompatível da contabilização de ciclos';
  end if;
  if not exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_caixa'::regclass
      and tgname = 'amigos_retro_manual_proteger_caixa' and not tgisinternal) then
    create trigger amigos_retro_manual_proteger_caixa before insert on public.amigos_caixa
      for each row execute function public.amigos_retro_manual_proteger_caixa();
  elsif not exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_caixa'::regclass
      and tgname = 'amigos_retro_manual_proteger_caixa' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 7 and tgfoid = 'public.amigos_retro_manual_proteger_caixa()'::regprocedure) then
    raise exception 'Gatilho de reserva do caixa incompatível';
  end if;
  if not exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_retro_manual_proteger_estado' and not tgisinternal) then
    create trigger amigos_retro_manual_proteger_estado before update or delete on public.amigos_usuarios
      for each row execute function public.amigos_retro_manual_proteger_estado();
  elsif not exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_retro_manual_proteger_estado' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 27 and tgfoid = 'public.amigos_retro_manual_proteger_estado()'::regprocedure) then
    raise exception 'Gatilho de proteção da retroalimentação incompatível';
  end if;
end;
$migration$;

do $migration$
declare
  signature constant text := 'public.amigos_retroalimentacao_5050()';
  definition text;
  old_guard constant text := '  if pg_catalog.current_setting(''amigos.test_reset'', true) = ''1'' then return new; end if;';
  new_guard constant text := '  if pg_catalog.current_setting(''amigos.test_reset'', true) = ''1''
    or pg_catalog.current_setting(''amigos.retro_manual'', true) = ''1'' then return new; end if;';
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Gatilho 50/50 não encontrado'; end if;
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  if strpos(definition, new_guard) = 0 then
    if length(definition) - length(replace(definition, old_guard, '')) <> length(old_guard) then
      raise exception 'Versão incompatível do gatilho 50/50';
    end if;
    execute replace(definition, old_guard, new_guard);
  end if;
end;
$migration$;

create or replace function public.amigos_aprovar_fila_inicial_manual(
  p_email text, p_purchase_id text, p_position_index integer, p_approved_at bigint
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  data jsonb;
  purchase jsonb;
  existing jsonb;
  entry jsonb;
  first_item record;
  purchase_index bigint;
  quantity integer;
  balance numeric;
  available numeric;
  ten_balance numeric;
  separated boolean;
  latest bigint;
  event_time bigint;
begin
  select separado_10 into separated from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  select user_data into data from public.amigos_usuarios where email = p_email for update;
  if data is null then raise exception 'Usuário não encontrado'; end if;
  if (select count(*) from jsonb_array_elements(coalesce(data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = p_purchase_id) <> 1 then raise exception 'Identificador de compra inválido ou duplicado'; end if;
  select item, ordinality - 1 into purchase, purchase_index
  from jsonb_array_elements(coalesce(data->'state'->'positionPurchases', '[]'::jsonb))
    with ordinality as records(item, ordinality)
  where item->>'id' = p_purchase_id;
  if purchase is null or purchase->>'status' is distinct from 'aprovado'
     or purchase->>'unitValue' is distinct from '5'
     or purchase->>'queueOrigin' is distinct from 'initial'
     or purchase->>'source' = 'referral_bonus' or purchase ? 'cycleUnlockBlockId'
     or coalesce((purchase->>'approvedAt')::bigint, 0) is distinct from p_approved_at then
    raise exception 'Posição inicial alterada ou inválida';
  end if;
  if (select count(*) from jsonb_array_elements(coalesce(data->'state'->'cycleReentries', '[]'::jsonb)) item
      where item->>'sourceType' = 'purchase' and item->>'sourceId' = p_purchase_id
        and (item->>'sourcePositionIndex')::integer = p_position_index) > 1 then
    raise exception 'Recompras vinculadas duplicadas exigem revisão';
  end if;
  select item into existing from jsonb_array_elements(coalesce(data->'state'->'cycleReentries', '[]'::jsonb)) item
    where item->>'sourceType' = 'purchase' and item->>'sourceId' = p_purchase_id
      and (item->>'sourcePositionIndex')::integer = p_position_index;
  if existing is not null then
    if existing->'manualRetro' = 'true'::jsonb then
      return jsonb_build_object('duplicate', true, 'state', data->'state');
    end if;
    raise exception 'A posição possui recompra anterior e exige revisão';
  end if;
  quantity := (purchase->>'quantity')::integer;
  if quantity is null or quantity not between 1 and 3
     or (quantity > 1 and purchase->'consolidatedQueue' is distinct from 'true'::jsonb)
     or p_position_index is distinct from 0 then
    raise exception 'Vagas históricas separadas exigem revisão';
  end if;
  if purchase->'balanceCredited' is distinct from 'false'::jsonb
     or coalesce(purchase->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(p_position_index)
     or exists (select 1 from jsonb_array_elements(coalesce(data->'state'->'cycleDeletions', '[]'::jsonb)) d
       where d->>'sourceType' = 'purchase' and d->>'sourceId' = p_purchase_id
         and (d->>'positionIndex')::integer = p_position_index
         and (d->>'approvedAt')::bigint = p_approved_at) then
    raise exception 'Posição já processada ou excluída; revise o histórico';
  end if;
  with candidates as (
    select u.email, p.item->>'id' as id, i.position,
      coalesce((p.item->>'approvedAt')::bigint, 0) as approved_at
    from public.amigos_usuarios u
    cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p(item)
    cross join lateral generate_series(0, case when p.item->'consolidatedQueue' = 'true'::jsonb
      then 0 else (p.item->>'quantity')::integer - 1 end) i(position)
    where p.item->>'status' = 'aprovado' and p.item->>'unitValue' = '5'
      and p.item->>'queueOrigin' = 'initial' and p.item->>'source' is distinct from 'referral_bonus'
      and not (p.item ? 'cycleUnlockBlockId')
      and not (coalesce(p.item->'cycleDepartures', '[]'::jsonb) @> jsonb_build_array(i.position))
      and not exists (select 1 from jsonb_array_elements(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d
        where d->>'sourceType' = 'purchase' and d->>'sourceId' = p.item->>'id'
          and (d->>'positionIndex')::integer = i.position
          and (d->>'approvedAt')::bigint = coalesce((p.item->>'approvedAt')::bigint, 0))
  )
  select c.*, (select count(distinct (d.email, d.id)) from candidates d where d.approved_at = c.approved_at) as tied
    into first_item from candidates c order by c.approved_at, c.email, c.id, c.position limit 1;
  if first_item is null or first_item.tied > 1 then raise exception 'Ordem da fila inicial exige revisão'; end if;
  if first_item.email is distinct from p_email or first_item.id is distinct from p_purchase_id
     or first_item.position is distinct from p_position_index or first_item.approved_at is distinct from p_approved_at then
    raise exception 'Somente a primeira posição da fila inicial pode ser aprovada';
  end if;
  balance := (data->'state'->>'balance')::numeric;
  if balance is null or balance < 0 or balance * 100 <> trunc(balance * 100)
     or balance * 100 + 500 * quantity > 9007199254740991 then raise exception 'Saldo inválido'; end if;
  select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
    into available from public.amigos_caixa;
  if separated then
    select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
      into ten_balance from public.amigos_caixa c join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
    available := available - greatest(ten_balance, 0);
  end if;
  available := available - public.amigos_retro_manual_reserva_total();
  if available < 1000 * quantity then raise exception 'Caixa insuficiente para o crédito e a reserva'; end if;
  select coalesce(max(value), 0) into latest from (
    select coalesce((p->>'approvedAt')::bigint, 0) as value from public.amigos_usuarios u
      cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
      where p->>'status' = 'aprovado'
    union all
    select coalesce((r->>'approvedAt')::bigint, 0) from public.amigos_usuarios u
      cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
  ) times;
  event_time := greatest((extract(epoch from clock_timestamp()) * 1000)::bigint, latest + 1);
  if event_time > 9007199254740991 then raise exception 'Ordem da fila inválida'; end if;
  entry := jsonb_build_object('id', pg_catalog.gen_random_uuid()::text, 'sourceType', 'purchase',
    'sourceId', p_purchase_id, 'sourcePositionIndex', p_position_index, 'unitValue', 5,
    'quantity', quantity, 'approvedAt', event_time, 'cycleApproved', false, 'manualRetro', true);
  data := jsonb_set(data, '{state,balance}', to_jsonb(balance + 5 * quantity));
  data := jsonb_set(data, array['state','positionPurchases',purchase_index::text,'cycleApprovals'],
    coalesce(purchase->'cycleApprovals', '[]'::jsonb) || jsonb_build_array(p_position_index), true);
  data := jsonb_set(data, array['state','positionPurchases',purchase_index::text,'cycleDepartures'],
    coalesce(purchase->'cycleDepartures', '[]'::jsonb) || jsonb_build_array(p_position_index), true);
  data := jsonb_set(data, '{state,cycleReentries}',
    coalesce(data->'state'->'cycleReentries', '[]'::jsonb) || jsonb_build_array(entry), true);
  perform pg_catalog.set_config('amigos.retro_manual', '1', true);
  update public.amigos_usuarios set user_data = data where email = p_email;
  perform pg_catalog.set_config('amigos.retro_manual', '0', true);
  return jsonb_build_object('duplicate', false, 'state', data->'state');
end;
$$;

create or replace function public.amigos_aprovar_retro_manual(p_email text, p_entry_id text, p_approved_at bigint)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  data jsonb;
  entry jsonb;
  source jsonb;
  entry_index bigint;
  quantity integer;
  balance numeric;
  available numeric;
  ten_balance numeric;
  separated boolean;
begin
  select separado_10 into separated from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  select user_data into data from public.amigos_usuarios where email = p_email for update;
  if data is null then raise exception 'Usuário não encontrado'; end if;
  if (select count(*) from jsonb_array_elements(coalesce(data->'state'->'cycleReentries', '[]'::jsonb)) item
      where item->>'id' = p_entry_id) <> 1 then raise exception 'Identificador de recompra inválido ou duplicado'; end if;
  select item, ordinality - 1 into entry, entry_index
  from jsonb_array_elements(coalesce(data->'state'->'cycleReentries', '[]'::jsonb))
    with ordinality as records(item, ordinality) where item->>'id' = p_entry_id;
  if entry is null or entry->'manualRetro' is distinct from 'true'::jsonb
     or entry->>'unitValue' is distinct from '5' or entry->>'sourceType' is distinct from 'purchase'
     or (entry->>'sourcePositionIndex')::integer is distinct from 0
     or (entry->>'approvedAt')::bigint is distinct from p_approved_at then
    raise exception 'Retroalimentação alterada ou pendente de revisão';
  end if;
  if entry->'stage3Approved' = 'true'::jsonb then
    return jsonb_build_object('duplicate', true, 'state', data->'state');
  end if;
  if (select count(*) from jsonb_array_elements(coalesce(data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = entry->>'sourceId' and item->>'status' = 'aprovado') <> 1 then
    raise exception 'Origem da retroalimentação inválida ou duplicada';
  end if;
  select item into source from jsonb_array_elements(coalesce(data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->>'id' = entry->>'sourceId' and item->>'status' = 'aprovado';
  quantity := (entry->>'quantity')::integer;
  if source is null or source->>'unitValue' is distinct from '5'
     or quantity is null or quantity not between 1 and 3
     or (source->>'quantity')::integer is distinct from quantity
     or exists (select 1 from jsonb_array_elements(coalesce(data->'state'->'cycleDeletions', '[]'::jsonb)) d
       where d->>'sourceType' = 'reentry' and d->>'sourceId' = p_entry_id
         and (d->>'positionIndex')::integer = 0 and (d->>'approvedAt')::bigint = p_approved_at) then
    raise exception 'Origem ou reserva da retroalimentação inválida';
  end if;
  balance := (data->'state'->>'balance')::numeric;
  if balance is null or balance < 0 or balance * 100 <> trunc(balance * 100)
     or balance * 100 + 1000 * quantity > 9007199254740991 then raise exception 'Saldo inválido'; end if;
  select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
    into available from public.amigos_caixa;
  if separated then
    select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
      into ten_balance from public.amigos_caixa c join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
    available := available - greatest(ten_balance, 0);
  end if;
  available := available - public.amigos_retro_manual_reserva_total();
  if available < 500 * quantity then raise exception 'Caixa insuficiente para completar o crédito'; end if;
  data := jsonb_set(data, '{state,balance}', to_jsonb(balance + 10 * quantity));
  data := jsonb_set(data, array['state','cycleReentries',entry_index::text,'stage3Approved'], 'true'::jsonb, true);
  perform pg_catalog.set_config('amigos.retro_manual', '1', true);
  update public.amigos_usuarios set user_data = data where email = p_email;
  perform pg_catalog.set_config('amigos.retro_manual', '0', true);
  return jsonb_build_object('duplicate', false, 'state', data->'state');
end;
$$;

create or replace function public.amigos_regra_retro_manual()
returns boolean language sql stable security invoker set search_path = ''
as $$
  select public.amigos_regra_fila_inicial_manual()
    and exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_caixa_registrar_ciclos' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 17 and tgfoid = pg_catalog.to_regprocedure('public.amigos_caixa_registrar_ciclos()'))
    and exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_retroalimentacao_5050' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 19 and tgfoid = pg_catalog.to_regprocedure('public.amigos_retroalimentacao_5050()'))
    and exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_caixa'::regclass
      and tgname = 'amigos_retro_manual_proteger_caixa' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 7 and tgfoid = 'public.amigos_retro_manual_proteger_caixa()'::regprocedure)
    and exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_retro_manual_proteger_estado' and not tgisinternal and tgenabled in ('O', 'A')
      and tgtype = 27 and tgfoid = 'public.amigos_retro_manual_proteger_estado()'::regprocedure)
    and strpos(pg_catalog.pg_get_functiondef('public.amigos_caixa_registrar_ciclos()'::regprocedure),
      '(purchase->>''unitValue'')::bigint * (purchase->>''quantity'')::bigint * 100') > 0
    and strpos(pg_catalog.pg_get_functiondef('public.amigos_caixa_registrar_ciclos()'::regprocedure),
      '(source->>''unitValue'')::bigint * coalesce((source->>''quantity'')::bigint, 1) * 2 * 100') > 0
    and strpos(pg_catalog.pg_get_functiondef('public.amigos_caixa_registrar_ciclos()'::regprocedure),
      'amigos.cycle_ten_v2') > 0
    and strpos(pg_catalog.pg_get_functiondef('public.amigos_retroalimentacao_5050()'::regprocedure),
      'pg_catalog.current_setting(''amigos.retro_manual'', true) = ''1''') > 0
$$;

revoke all on function public.amigos_retro_manual_reserva_total() from public, anon, authenticated;
revoke all on function public.amigos_retro_manual_proteger_caixa() from public, anon, authenticated;
revoke all on function public.amigos_retro_manual_proteger_estado() from public, anon, authenticated;
revoke all on function public.amigos_aprovar_fila_inicial_manual(text, text, integer, bigint) from public, anon, authenticated;
revoke all on function public.amigos_aprovar_retro_manual(text, text, bigint) from public, anon, authenticated;
revoke all on function public.amigos_regra_retro_manual() from public, anon, authenticated;
grant execute on function public.amigos_retro_manual_reserva_total() to service_role;
grant execute on function public.amigos_aprovar_fila_inicial_manual(text, text, integer, bigint) to service_role;
grant execute on function public.amigos_aprovar_retro_manual(text, text, bigint) to service_role;
grant execute on function public.amigos_regra_retro_manual() to service_role;
notify pgrst, 'reload schema';
commit;

-- Para revisão, sem incluir automaticamente recompras históricas no novo fluxo:
-- select u.email, r.item from public.amigos_usuarios u
-- cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r(item)
-- where r.item->>'unitValue' = '5' and r.item->'manualRetro' is distinct from 'true'::jsonb
--   and r.item->'stage3Approved' is distinct from 'true'::jsonb;
-- Para identificar compras antigas com vagas individuais pendentes de revisão:
-- select u.email, p.item from public.amigos_usuarios u
-- cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p(item)
-- where p.item->>'status' = 'aprovado' and p.item->>'unitValue' = '5'
--   and p.item->>'queueOrigin' = 'initial' and (p.item->>'quantity')::integer > 1
--   and p.item->'consolidatedQueue' is distinct from 'true'::jsonb;
