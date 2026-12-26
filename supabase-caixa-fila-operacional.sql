-- Revise e teste em banco isolado. Requer a fila operacional e as migracoes
-- de caixa, caixa de R$ 10 e reserva manual. Execute o arquivo inteiro.
-- Esta migracao NAO credita saldo e NAO modifica lancamentos antigos.
-- Pare os servidores, faca backup e atualize o backend antes de reinicia-los.
-- Lancamentos antigos sem approval_ref precisam de conciliacao manual.
begin;

alter table public.amigos_caixa add column if not exists approval_ref text;
create unique index if not exists amigos_caixa_approval_ref_unico
  on public.amigos_caixa (approval_ref) where approval_ref is not null;

do $$
begin
  if to_regprocedure('public.amigos_fila_operacional_mover_sem_caixa(uuid,bigint,text)') is not null
    or to_regprocedure('public.amigos_fila_operacional_mover_com_caixa(uuid,bigint,text)') is not null then
    raise exception 'A migracao da fila operacional com caixa ja existe; revise antes de executar';
  end if;
  if to_regprocedure('public.amigos_fila_operacional_mover(uuid,bigint,text)') is null
    or to_regprocedure('public.amigos_retro_manual_reserva_total()') is null
    or to_regclass('public.amigos_caixa_dez_lancamentos') is null
    or to_regclass('public.amigos_caixa_configuracao') is null then
    raise exception 'Migre a fila operacional e os controles de caixa antes de continuar';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.amigos_caixa'::regclass
      and t.tgname = 'amigos_caixa_dez_depois' and not t.tgisinternal
      and t.tgenabled in ('O', 'A') and t.tgtype = 5
      and t.tgfoid = to_regprocedure('public.amigos_caixa_dez_depois()')
  ) or strpos(pg_catalog.pg_get_functiondef(
    'public.amigos_caixa_dez_depois()'::regprocedure), 'amigos_caixa_dez_lancamentos') = 0 then
    raise exception 'Gatilho do caixa separado ausente ou incompativel';
  end if;
  if strpos(pg_catalog.pg_get_functiondef(
    'public.amigos_retro_manual_reserva_total()'::regprocedure), 'manualRetro') = 0
    or strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_retro_manual_reserva_total()'::regprocedure), 'stage3Approved') = 0 then
    raise exception 'Funcao da reserva manual incompativel';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_index i
    where i.indexrelid = 'public.amigos_caixa_approval_ref_unico'::regclass
      and i.indrelid = 'public.amigos_caixa'::regclass and i.indisunique and i.indisvalid
      and pg_catalog.pg_get_indexdef(i.indexrelid) like '%(approval_ref) WHERE (approval_ref IS NOT NULL)%'
  ) then raise exception 'Indice de idempotencia invalido; revise antes de executar'; end if;
end;
$$;

alter function public.amigos_fila_operacional_mover(uuid, bigint, text)
  rename to amigos_fila_operacional_mover_sem_caixa;
revoke all on function public.amigos_fila_operacional_mover_sem_caixa(uuid, bigint, text)
  from public, anon, authenticated, service_role;

create function public.amigos_fila_operacional_mover_com_caixa(p_id uuid, p_revision bigint, p_stage text)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  moved jsonb;
  position_row record;
  current_source jsonb;
  root_purchase jsonb;
  root_type text;
  root_id text;
  root_index integer;
  seen text[] := array[]::text[];
  source_count bigint;
  quantity bigint;
  amount bigint;
  cash_balance numeric;
  ten_balance numeric := 0;
  reserved numeric;
  available numeric;
  separated boolean;
  ref text;
  event_time timestamptz;
begin
  if p_id is null or p_revision is null or p_revision < 0
    or p_stage is null or p_stage not in ('initial', 'retro') then
    raise exception 'Identificacao da fila operacional invalida';
  end if;
  select separado_10 into separated from public.amigos_caixa_configuracao where id = true for update;
  if not found or separated is null then raise exception 'Configuracao do caixa nao encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  perform pg_catalog.pg_advisory_xact_lock(887562450002::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  moved := public.amigos_fila_operacional_mover_sem_caixa(p_id, p_revision, p_stage);
  if moved->'duplicate' = 'true'::jsonb then return moved; end if;
  if moved->'duplicate' is distinct from 'false'::jsonb then
    raise exception 'Resposta invalida da movimentacao';
  end if;

  ref := 'operational:' || p_id::text || ':' || p_revision::text;
  if exists (select 1 from public.amigos_caixa where approval_ref = ref) then
    raise exception 'Lancamento da aprovacao ja existe; revise a fila';
  end if;
  select count(*) into source_count from public.amigos_fila_operacional f
  join public.amigos_usuarios u on lower(btrim(u.email)) = f.email
    and coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), '') = f.account_generation
  where f.id = p_id and f.active;
  if source_count <> 1 then raise exception 'Proprietario da posicao nao encontrado ou duplicado'; end if;
  select f.*, u.user_data, coalesce(nullif(u.name, ''), 'Usuario') as owner_name
    into position_row
  from public.amigos_fila_operacional f
  join public.amigos_usuarios u on lower(btrim(u.email)) = f.email
    and coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), '') = f.account_generation
  where f.id = p_id and f.active;
  if not found then raise exception 'Proprietario da posicao nao encontrado'; end if;
  if position_row.revision <> p_revision + 1
    or position_row.stage <> (case when p_stage = 'initial' then 'retro' else 'initial' end) then
    raise exception 'Resultado da movimentacao invalido';
  end if;

  root_type := position_row.source_type;
  root_id := position_row.source_id;
  root_index := position_row.source_index;
  while root_type = 'reentry' loop
    if root_id = any(seen) then raise exception 'Origem circular da posicao operacional'; end if;
    seen := array_append(seen, root_id);
    select count(*), (array_agg(item))[1] into source_count, current_source
    from jsonb_array_elements(coalesce(position_row.user_data->'state'->'cycleReentries', '[]'::jsonb)) item
    where item->>'id' = root_id;
    if source_count <> 1 or (current_source->>'unitValue')::integer is distinct from position_row.unit_value
      or current_source->>'sourceType' not in ('purchase', 'reentry')
      or coalesce(current_source->>'sourceId', '') = ''
      or coalesce(current_source->>'sourcePositionIndex', '') !~ '^[0-9]+$' then
      raise exception 'Origem da posicao operacional exige revisao';
    end if;
    root_type := current_source->>'sourceType';
    root_id := current_source->>'sourceId';
    root_index := (current_source->>'sourcePositionIndex')::integer;
    if root_type = 'reentry' and root_index <> 0 then
      raise exception 'Origem da posicao operacional exige revisao';
    end if;
  end loop;
  select count(*), (array_agg(item))[1] into source_count, root_purchase
  from jsonb_array_elements(coalesce(position_row.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
  where item->>'id' = root_id;
  if root_type <> 'purchase' or source_count <> 1
    or root_purchase->>'status' is distinct from 'aprovado'
    or (root_purchase->>'unitValue')::integer is distinct from position_row.unit_value
    or coalesce(root_purchase->>'quantity', '') !~ '^[0-9]+$'
    or (root_purchase->>'quantity')::bigint < 1 or root_index is null or root_index < 0
    or root_index >= (case when root_purchase->'consolidatedQueue' = 'true'::jsonb
      or root_purchase->'singleCycleSlot' = 'true'::jsonb then 1
      else (root_purchase->>'quantity')::integer end) then
    raise exception 'Origem da posicao operacional exige revisao';
  end if;
  if (root_purchase ? 'consolidatedQueue' and
      (jsonb_typeof(root_purchase->'consolidatedQueue') <> 'boolean'
       or (root_purchase->'consolidatedQueue' = 'true'::jsonb and position_row.unit_value <> 5)))
    or (root_purchase ? 'singleCycleSlot' and
      (jsonb_typeof(root_purchase->'singleCycleSlot') <> 'boolean'
       or (root_purchase->'singleCycleSlot' = 'true'::jsonb and position_row.unit_value <> 10))) then
    raise exception 'Origem da posicao operacional exige revisao';
  end if;
  if root_purchase->'cycleRestartQueue' = 'true'::jsonb and
    (coalesce(root_purchase->>'cycleUnlockBlockId', '') = '' or position_row.unit_value <> 5
      or root_purchase->>'quantity' <> '1' or root_purchase->'consolidatedQueue' is distinct from 'true'::jsonb
      or coalesce(root_purchase->>'cycleRestartQuantity', '') !~ '^[1-3]$'
      or root_purchase->>'paymentQuantity' is distinct from root_purchase->>'cycleRestartQuantity') then
    raise exception 'Origem da posicao operacional exige revisao';
  end if;
  quantity := case
    when root_purchase->'cycleRestartQueue' = 'true'::jsonb
      and root_purchase->'consolidatedQueue' = 'true'::jsonb
      then (root_purchase->>'cycleRestartQuantity')::bigint
    when root_purchase->'consolidatedQueue' = 'true'::jsonb
      or root_purchase->'singleCycleSlot' = 'true'::jsonb
      then (root_purchase->>'quantity')::bigint
    else 1 end;
  if quantity is null or quantity < 1 or quantity > 4503599627370 then
    raise exception 'Quantidade da posicao operacional invalida';
  end if;
  amount := position_row.unit_value * quantity * case when p_stage = 'retro' then 200 else 100 end;
  if amount > 9007199254740991 then raise exception 'Valor do caixa invalido'; end if;
  select coalesce(sum(case when type = 'entrada' then amount_cents else -amount_cents end), 0)
    into cash_balance from public.amigos_caixa;
  reserved := public.amigos_retro_manual_reserva_total();
  if reserved is null or reserved < 0 then raise exception 'Reserva de caixa invalida'; end if;
  if separated then
    select coalesce(sum(case when c.type = 'entrada' then c.amount_cents else -c.amount_cents end), 0)
      into ten_balance from public.amigos_caixa c
      join public.amigos_caixa_dez_lancamentos d on d.cash_id = c.id;
  end if;
  available := case when separated and position_row.unit_value = 10
    then least(cash_balance - reserved, ten_balance)
    else cash_balance - greatest(ten_balance, 0) - reserved end;
  if available < amount then raise exception 'Caixa disponivel insuficiente para esta aprovacao'; end if;

  event_time := clock_timestamp();
  insert into public.amigos_caixa
    (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value, approval_ref)
  values (pg_catalog.gen_random_uuid(), 'saida', amount,
    left(case when p_stage = 'initial' then 'Fila operacional - Etapa 1 - '
      else 'Fila operacional - Retroalimentacao - ' end ||
      position_row.owner_name || ' (' || position_row.email || ')', 300),
    event_time, event_time, position_row.unit_value, ref);
  return moved;
end;
$$;

create function public.amigos_fila_operacional_mover(p_id uuid, p_revision bigint, p_stage text)
returns jsonb language sql security invoker set search_path = ''
as $$ select public.amigos_fila_operacional_mover_com_caixa(p_id, p_revision, p_stage) $$;

revoke all on function public.amigos_fila_operacional_mover_com_caixa(uuid, bigint, text)
  from public, anon, authenticated;
grant execute on function public.amigos_fila_operacional_mover_com_caixa(uuid, bigint, text) to service_role;
revoke all on function public.amigos_fila_operacional_mover(uuid, bigint, text)
  from public, anon, authenticated;
grant execute on function public.amigos_fila_operacional_mover(uuid, bigint, text) to service_role;
notify pgrst, 'reload schema';
commit;
