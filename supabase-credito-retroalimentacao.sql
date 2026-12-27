-- Requer supabase-credito-fila-inicial.sql. Testar em banco isolado.
-- Pare os servidores, faca backup e implante este SQL e o backend juntos.
begin;

do $validation$
begin
  if to_regprocedure('public.amigos_fila_operacional_mover_com_credito(uuid,bigint,text)') is null
    or to_regprocedure('public.amigos_proteger_credito_fila_inicial()') is null
    or to_regprocedure('public.amigos_fila_operacional_mover_com_credito_v2(uuid,bigint,text)') is not null
    or to_regclass('public.amigos_creditos_retro_operacional') is not null then
    raise exception 'Migracao da fila inicial ausente ou credito da retroalimentacao ja instalado';
  end if;
  if strpos(pg_catalog.pg_get_functiondef('public.amigos_proteger_credito_fila_inicial()'::regprocedure),
      'cycleApprovals') = 0
    or strpos(pg_catalog.pg_get_functiondef('public.amigos_proteger_credito_fila_inicial()'::regprocedure),
      'operationalCreditVersion') = 0
    or strpos(pg_catalog.pg_get_functiondef('public.amigos_proteger_credito_fila_inicial()'::regprocedure),
      'amigos.credito_fila_inicial') = 0
    or not exists (select 1 from pg_catalog.pg_trigger
      where tgrelid = 'public.amigos_usuarios'::regclass
        and tgname = 'zzzz_amigos_proteger_credito_fila_inicial'
        and tgfoid = 'public.amigos_proteger_credito_fila_inicial()'::regprocedure
        and not tgisinternal and tgenabled in ('O', 'A')) then
    raise exception 'Protecao da fila inicial incompativel';
  end if;
  if strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_fila_operacional_mover_com_credito(uuid,bigint,text)'::regprocedure),
      'amigos_fila_operacional_mover_com_caixa') = 0
    or not (select prosecdef from pg_catalog.pg_proc
      where oid = 'public.amigos_fila_operacional_mover_com_credito(uuid,bigint,text)'::regprocedure)
    or exists (select 1 from pg_catalog.pg_trigger
      where tgrelid = 'public.amigos_usuarios'::regclass
        and not tgisinternal and tgenabled in ('O', 'A')
        and (tgtype::integer & 2) <> 0 and (tgtype::integer & 16) <> 0
        and tgname > 'zzzz_amigos_proteger_credito_fila_inicial') then
    raise exception 'Funcao ou ordem dos gatilhos de credito incompativel';
  end if;
end;
$validation$;

create table public.amigos_creditos_retro_operacional (
  position_id uuid not null,
  revision bigint not null check (revision >= 0),
  email text not null,
  account_generation text not null,
  amount_cents bigint not null check (amount_cents in (1000, 2000, 3000)),
  created_at timestamptz not null default clock_timestamp(),
  primary key (position_id, revision)
);
alter table public.amigos_creditos_retro_operacional enable row level security;
revoke all on public.amigos_creditos_retro_operacional from public, anon, authenticated, service_role;

create or replace function public.amigos_proteger_credito_fila_inicial()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.amigos_fila_operacional f
    cross join lateral jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
    where f.active and f.stage = 'retro' and f.unit_value = 5 and f.source_type = 'purchase'
      and f.email = lower(btrim(old.email))
      and f.account_generation = coalesce(nullif(btrim(old.user_data->>'accountGeneration'), ''), '')
      and p->>'id' = f.source_id
      and coalesce(p->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(f.source_index)
      and not exists (
        select 1 from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) previous
        where previous->>'id' = f.source_id
          and coalesce(previous->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(f.source_index)
      )
  ) then raise exception 'Esta posicao ja esta na retroalimentacao'; end if;
  if exists (
    select 1
    from public.amigos_fila_operacional f
    join public.amigos_creditos_retro_operacional c
      on c.position_id = f.id and c.revision = f.last_revision
    cross join lateral jsonb_array_elements(coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
    where f.active and f.stage = 'initial' and f.unit_value = 5 and f.source_type = 'reentry'
      and f.email = lower(btrim(old.email))
      and f.account_generation = coalesce(nullif(btrim(old.user_data->>'accountGeneration'), ''), '')
      and c.email = f.email and c.account_generation = f.account_generation
      and r->>'id' = f.source_id and r->'stage3Approved' = 'true'::jsonb
      and not exists (
        select 1 from jsonb_array_elements(coalesce(old.user_data->'state'->'cycleReentries', '[]'::jsonb)) previous
        where previous->>'id' = f.source_id and previous->'stage3Approved' = 'true'::jsonb
      )
  ) then raise exception 'Esta posicao ja foi aprovada na retroalimentacao'; end if;
  if old.user_data->'state'->'operationalCreditVersion'
      is distinct from new.user_data->'state'->'operationalCreditVersion' then
    raise exception 'Credito da fila desatualizado; reinicie o servidor e sincronize a conta';
  end if;
  if current_setting('amigos.credito_fila_inicial', true) = '1' then
    new.user_data := jsonb_set(new.user_data, '{state,operationalCreditVersion}',
      to_jsonb(pg_catalog.gen_random_uuid()::text), true);
  end if;
  return new;
end;
$$;

create function public.amigos_fila_operacional_mover_com_credito_v2(
  p_id uuid, p_revision bigint, p_stage text
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  moved jsonb;
  item record;
  amount bigint;
  balance numeric;
  saved_state jsonb;
begin
  moved := public.amigos_fila_operacional_mover_com_credito(p_id, p_revision, p_stage);
  if p_stage <> 'retro' or moved->'unitValue' is distinct from '5'::jsonb then return moved; end if;
  select f.*, u.user_data into item
  from public.amigos_fila_operacional f
  join public.amigos_usuarios u on lower(btrim(u.email)) = f.email
    and coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), '') = f.account_generation
  where f.id = p_id and f.active;
  if not found then raise exception 'Posicao ou proprietario nao encontrado'; end if;

  if moved->'duplicate' = 'false'::jsonb then
    select amount_cents into amount from public.amigos_caixa
      where approval_ref = 'operational:' || p_id::text || ':' || p_revision::text;
    if amount is null or amount not in (1000, 2000, 3000) then
      raise exception 'Valor da retroalimentacao exige revisao';
    end if;
    if jsonb_typeof(item.user_data->'state'->'balance') is distinct from 'number' then
      raise exception 'Saldo invalido';
    end if;
    balance := (item.user_data->'state'->>'balance')::numeric;
    if balance < 0 or balance * 100 <> trunc(balance * 100)
      or balance * 100 + amount > 9007199254740991 then raise exception 'Saldo invalido'; end if;
    perform pg_catalog.set_config('amigos.credito_fila_inicial', '1', true);
    update public.amigos_usuarios
      set user_data = jsonb_set(user_data, '{state,balance}', to_jsonb(balance + amount / 100.0))
      where lower(btrim(email)) = item.email
        and coalesce(nullif(btrim(user_data->>'accountGeneration'), ''), '') = item.account_generation;
    if not found then raise exception 'Proprietario da posicao nao encontrado'; end if;
    perform pg_catalog.set_config('amigos.credito_fila_inicial', '0', true);
    select user_data->'state' into saved_state from public.amigos_usuarios
      where lower(btrim(email)) = item.email
        and coalesce(nullif(btrim(user_data->>'accountGeneration'), ''), '') = item.account_generation;
    if jsonb_typeof(saved_state->'balance') is distinct from 'number'
      or (saved_state->>'balance')::numeric is distinct from balance + amount / 100.0 then
      raise exception 'O saldo salvo difere do credito aprovado';
    end if;
    insert into public.amigos_creditos_retro_operacional(position_id, revision, email, account_generation, amount_cents)
      values (p_id, p_revision, item.email, item.account_generation, amount);
  else
    if not exists (select 1 from public.amigos_creditos_retro_operacional
      where position_id = p_id and revision = p_revision
        and email = item.email and account_generation = item.account_generation) then
      raise exception 'Aprovacao anterior a migracao exige conciliacao';
    end if;
    saved_state := item.user_data->'state';
  end if;
  if jsonb_typeof(saved_state->'operationalCreditVersion') is distinct from 'string' then
    raise exception 'Versao do credito invalida';
  end if;
  return moved || jsonb_build_object('ownerEmail', item.email,
    'accountGeneration', item.account_generation, 'state', saved_state);
end;
$$;

revoke all on function public.amigos_proteger_credito_fila_inicial() from public, anon, authenticated, service_role;
revoke all on function public.amigos_fila_operacional_mover_com_credito(uuid, bigint, text)
  from public, anon, authenticated, service_role;
revoke all on function public.amigos_fila_operacional_mover_com_caixa(uuid, bigint, text),
  public.amigos_fila_operacional_mover_sem_caixa(uuid, bigint, text),
  public.amigos_fila_operacional_mover(uuid, bigint, text)
  from public, anon, authenticated, service_role;
revoke all on function public.amigos_fila_operacional_mover_com_credito_v2(uuid, bigint, text)
  from public, anon, authenticated;
grant execute on function public.amigos_fila_operacional_mover_com_credito_v2(uuid, bigint, text) to service_role;
notify pgrst, 'reload schema';
commit;
