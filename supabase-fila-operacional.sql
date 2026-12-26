-- Fila operacional independente: nao altera compras, bloqueios, saldos ou caixa.
-- Revise e teste em banco isolado antes de aplicar. Execute o arquivo inteiro.
begin;

create sequence public.amigos_fila_operacional_ordem
  as bigint minvalue 1 maxvalue 9007199254740990;

create table public.amigos_fila_operacional (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  email text not null,
  account_generation text not null,
  source_type text not null check (source_type in ('purchase', 'reentry')),
  source_id text not null check (source_id <> ''),
  source_index integer not null check (source_index >= 0),
  source_time bigint not null check (source_time between 0 and 9007199254740991),
  unit_value integer not null check (unit_value in (5, 10)),
  stage text not null check (stage in ('initial', 'retro')),
  queue_order bigint not null unique,
  revision bigint not null default 0,
  last_revision bigint,
  last_stage text,
  active boolean not null default true,
  unique (email, account_generation, source_type, source_id, source_index, source_time)
);

alter table public.amigos_fila_operacional enable row level security;
revoke all on public.amigos_fila_operacional from public, anon, authenticated;
revoke all on sequence public.amigos_fila_operacional_ordem from public, anon, authenticated;
grant select, insert, update on public.amigos_fila_operacional to service_role;
grant usage, select on sequence public.amigos_fila_operacional_ordem to service_role;

create view public.amigos_fila_operacional_origens as
with records as (
  select lower(btrim(u.email)) as email,
    coalesce(nullif(u.name, ''), nullif(u.user_data->>'name', ''), 'Sem nome') as name,
    coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), '') as account_generation,
    u.user_data->'state' as state, p.item,
    'purchase'::text as source_type,
    case when p.item->'consolidatedQueue' = 'true'::jsonb
       or p.item->'singleCycleSlot' = 'true'::jsonb then 1
      else (p.item->>'quantity')::integer end as slots
  from public.amigos_usuarios u
  cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p(item)
  where p.item->>'status' = 'aprovado' and p.item->>'unitValue' in ('5', '10')
    and (p.item->>'quantity')::integer >= 1
  union all
  select lower(btrim(u.email)), coalesce(nullif(u.name, ''), nullif(u.user_data->>'name', ''), 'Sem nome'),
    coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), ''),
    u.user_data->'state', r.item, 'reentry'::text, 1
  from public.amigos_usuarios u
  cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r(item)
  where r.item->>'unitValue' in ('5', '10')
    and r.item->'stage3Approved' is distinct from 'true'::jsonb
), candidates as (
  select records.*, i.n as source_index,
    coalesce((item->>'approvedAt')::bigint, 0) as source_time
  from records cross join lateral generate_series(0, slots - 1) i(n)
)
select email, name, account_generation, source_type, item->>'id' as source_id, source_index,
  source_time, (item->>'unitValue')::integer as unit_value,
  case when source_type = 'purchase' and item->'cycleRestartQueue' = 'true'::jsonb
    then (item->>'cycleRestartQuantity')::integer
    when source_type = 'reentry' and item->'quantity' is null
      and item->>'unitValue' = '5' and item->'cycleApproved' = 'false'::jsonb
      and item->>'sourceType' = 'purchase' and item->'sourcePositionIndex' = '0'::jsonb
    then coalesce((
      select q.quantity from jsonb_array_elements(coalesce(state->'positionPurchases', '[]'::jsonb)) p,
        lateral (select case when p->'cycleRestartQueue' = 'true'::jsonb
          then (p->>'cycleRestartQuantity')::integer else (p->>'quantity')::integer end as quantity) q
      where p->>'id' = item->>'sourceId' and p->>'status' = 'aprovado'
        and p->>'unitValue' = '5' and q.quantity between 1 and 3
        and (q.quantity = 1 or p->'consolidatedQueue' = 'true'::jsonb)
      limit 1
    ), 1)
    else coalesce((item->>'quantity')::integer, 1) end as quantity,
  (state->'manualCycleBlock'->'active' = 'true'::jsonb
    or state->'needsNextCycle' = 'true'::jsonb) is true as blocked
from candidates c
where not (source_type = 'purchase'
    and coalesce(item->'cycleDepartures', '[]'::jsonb) @> jsonb_build_array(source_index))
  and not exists (
    select 1 from jsonb_array_elements(coalesce(state->'cycleDeletions', '[]'::jsonb)) d
    where d->>'sourceType' = c.source_type and d->>'sourceId' = c.item->>'id'
      and (d->>'positionIndex')::integer = c.source_index
      and (d->>'approvedAt')::bigint = c.source_time
  );

revoke all on public.amigos_fila_operacional_origens from public, anon, authenticated;
grant select on public.amigos_fila_operacional_origens to service_role;

create function public.amigos_fila_operacional_sincronizar()
returns void language plpgsql security invoker set search_path = ''
as $$
declare origin record; existing public.amigos_fila_operacional%rowtype;
begin
  perform pg_catalog.pg_advisory_xact_lock(887562450002::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_fila_operacional in share row exclusive mode;
  if exists (
    select 1 from public.amigos_fila_operacional_origens
    where source_id is null or source_id = '' or source_time < 0
      or source_time > 9007199254740991 or quantity is null or quantity < 1
  ) then raise exception 'Origem invalida na fila operacional'; end if;
  if exists (
    select 1 from public.amigos_fila_operacional_origens
    group by email, account_generation, source_type, source_id, source_index, source_time having count(*) > 1
  ) then raise exception 'Origem duplicada na fila operacional'; end if;
  update public.amigos_fila_operacional f set active = false
  where f.active and not exists (
    select 1 from public.amigos_fila_operacional_origens o
    where (o.email, o.account_generation, o.source_type, o.source_id, o.source_index, o.source_time) =
      (f.email, f.account_generation, f.source_type, f.source_id, f.source_index, f.source_time)
  );
  for origin in
    select * from public.amigos_fila_operacional_origens o
    order by o.source_time, o.email collate "C", o.source_type collate "C",
      o.source_id collate "C", o.source_index
  loop
    select * into existing from public.amigos_fila_operacional f
    where (origin.email, origin.account_generation, origin.source_type, origin.source_id, origin.source_index, origin.source_time) =
      (f.email, f.account_generation, f.source_type, f.source_id, f.source_index, f.source_time);
    if not found then
      insert into public.amigos_fila_operacional
        (email, account_generation, source_type, source_id, source_index, source_time, unit_value, stage, queue_order)
      values (origin.email, origin.account_generation, origin.source_type, origin.source_id,
        origin.source_index, origin.source_time, origin.unit_value,
        case when origin.source_type = 'purchase' then 'initial' else 'retro' end,
        nextval('public.amigos_fila_operacional_ordem'));
    elsif existing.unit_value <> origin.unit_value then
      raise exception 'Valor da origem da fila operacional foi alterado';
    elsif not existing.active then
      update public.amigos_fila_operacional set active = true,
        stage = case when origin.source_type = 'purchase' then 'initial' else 'retro' end,
        queue_order = nextval('public.amigos_fila_operacional_ordem'),
        revision = revision + 1, last_revision = null, last_stage = null
      where id = existing.id;
    end if;
  end loop;
end;
$$;

create function public.amigos_fila_operacional_listar()
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare result jsonb;
begin
  perform public.amigos_fila_operacional_sincronizar();
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id, 'email', f.email, 'name', o.name, 'unitValue', f.unit_value,
    'sourceType', f.source_type, 'sourceId', f.source_id, 'positionIndex', f.source_index,
    'approvedAt', f.source_time, 'purchasedPositions', o.quantity, 'blocked', o.blocked,
    'stage', f.stage, 'order', f.queue_order, 'revision', f.revision
  ) order by f.queue_order), '[]'::jsonb) into result
  from public.amigos_fila_operacional f
  join public.amigos_fila_operacional_origens o
    on (o.email, o.account_generation, o.source_type, o.source_id, o.source_index, o.source_time) =
       (f.email, f.account_generation, f.source_type, f.source_id, f.source_index, f.source_time)
  where f.active;
  return result;
end;
$$;

create function public.amigos_fila_operacional_mover(p_id uuid, p_revision bigint, p_stage text)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare item public.amigos_fila_operacional%rowtype;
begin
  if p_id is null or p_revision is null or p_revision < 0
    or p_stage not in ('initial', 'retro') or p_stage is null then
    raise exception 'Identificacao da fila operacional invalida';
  end if;
  perform public.amigos_fila_operacional_sincronizar();
  select * into item from public.amigos_fila_operacional where id = p_id and active for update;
  if not found then raise exception 'Posicao nao encontrada; atualize a fila'; end if;
  if item.revision <> p_revision or item.stage <> p_stage then
    if item.last_revision = p_revision and item.last_stage = p_stage then
      return jsonb_build_object('duplicate', true);
    end if;
    raise exception 'Posicao alterada; atualize a fila';
  end if;
  if exists (select 1 from public.amigos_fila_operacional f
    where f.active and f.unit_value = item.unit_value and f.stage = item.stage
      and f.queue_order < item.queue_order) then
    raise exception 'Somente a primeira posicao da fila pode ser aprovada';
  end if;
  update public.amigos_fila_operacional set
    last_revision = revision, last_stage = stage, revision = revision + 1,
    stage = case when stage = 'initial' then 'retro' else 'initial' end,
    queue_order = nextval('public.amigos_fila_operacional_ordem')
  where id = p_id;
  return jsonb_build_object('duplicate', false);
end;
$$;

revoke all on function public.amigos_fila_operacional_sincronizar() from public, anon, authenticated;
revoke all on function public.amigos_fila_operacional_listar() from public, anon, authenticated;
revoke all on function public.amigos_fila_operacional_mover(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.amigos_fila_operacional_sincronizar() to service_role;
grant execute on function public.amigos_fila_operacional_listar() to service_role;
grant execute on function public.amigos_fila_operacional_mover(uuid, bigint, text) to service_role;
notify pgrst, 'reload schema';
commit;
