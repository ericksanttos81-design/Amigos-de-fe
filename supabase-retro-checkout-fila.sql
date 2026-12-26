-- Requer a fila operacional. Teste em banco isolado antes de aplicar.
-- Não altera a aprovação, o caixa ou o histórico financeiro.
begin;

create table if not exists public.amigos_retro_checkout_envios (
  queue_id uuid not null,
  revision bigint not null check (revision >= 0),
  email text not null,
  account_generation text not null,
  quantity integer not null check (quantity between 1 and 3),
  submitted_at timestamptz not null default now(),
  primary key (queue_id, revision)
);
alter table public.amigos_retro_checkout_envios enable row level security;
revoke all on public.amigos_retro_checkout_envios from public, anon, authenticated;
grant select, insert on public.amigos_retro_checkout_envios to service_role;

create or replace function public.amigos_retro_checkout_enviar(
  p_id uuid, p_revision bigint, p_email text, p_generation text,
  p_submit boolean, p_quantity integer, p_plan_table text, p_checkout_url text
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  item public.amigos_fila_operacional%rowtype;
  data jsonb;
  source jsonb;
  source_type text;
  source_id text;
  seen text[] := array[]::text[];
  matches bigint;
  initial_qty integer := 1;
  raw_quantity jsonb;
  plans jsonb;
  inserted boolean := false;
begin
  if p_id is null or p_revision is null or p_revision < 0
    or p_email is null or p_generation is null or p_submit is null then
    raise exception 'Identificacao da posicao invalida';
  end if;
  perform public.amigos_fila_operacional_sincronizar();
  select * into item from public.amigos_fila_operacional where id = p_id and active for update;
  if not found or item.email <> p_email or item.account_generation <> p_generation
    or item.unit_value <> 5 or item.stage <> 'retro' or item.revision <> p_revision
    or exists (select 1 from public.amigos_fila_operacional f
      where f.active and f.unit_value = 5 and f.stage = 'retro' and f.queue_order < item.queue_order) then
    raise exception 'Posicao alterada ou indisponivel; atualize a fila';
  end if;
  select count(*), (array_agg(u.user_data))[1] into matches, data
  from public.amigos_usuarios u
  where lower(btrim(u.email)) = p_email
    and coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), '') = p_generation;
  if matches <> 1 then raise exception 'Conta da posicao nao encontrada'; end if;
  if (data->'state'->'positionPurchases' is not null
      and jsonb_typeof(data->'state'->'positionPurchases') <> 'array')
    or (data->'state'->'cycleReentries' is not null
      and jsonb_typeof(data->'state'->'cycleReentries') <> 'array') then
    raise exception 'Historico da posicao invalido';
  end if;
  source_type := item.source_type;
  source_id := item.source_id;
  while source_type = 'reentry' loop
    if source_id = any(seen) then raise exception 'Origem circular da posicao'; end if;
    seen := array_append(seen, source_id);
    select count(*), (array_agg(r.value))[1] into matches, source
    from jsonb_array_elements(coalesce(data->'state'->'cycleReentries', '[]'::jsonb)) r(value)
    where r.value->>'id' = source_id;
    if matches > 1 then raise exception 'Origem duplicada da posicao'; end if;
    if matches = 0 then source_type := null; exit; end if;
    if source->'unitValue' is distinct from '5'::jsonb
      or source->>'sourceType' is null or source->>'sourceType' not in ('purchase', 'reentry')
      or coalesce(source->>'sourceId', '') = '' then
      raise exception 'Origem da posicao invalida';
    end if;
    source_type := source->>'sourceType';
    source_id := source->>'sourceId';
  end loop;
  if source_type is not null and source_type <> 'purchase' then raise exception 'Origem invalida'; end if;
  if source_type = 'purchase' then
    select count(*), (array_agg(p.value))[1] into matches, source
    from jsonb_array_elements(coalesce(data->'state'->'positionPurchases', '[]'::jsonb)) p(value)
    where p.value->>'id' = source_id;
    if matches > 1 then raise exception 'Compra de origem duplicada'; end if;
    if matches = 1 then
      if source->'unitValue' is distinct from '5'::jsonb or source->>'status' is distinct from 'aprovado' then
        raise exception 'Compra de origem invalida';
      end if;
      raw_quantity := case when source->'cycleRestartQueue' = 'true'::jsonb
        then source->'cycleRestartQuantity' else source->'quantity' end;
      if raw_quantity is not null and raw_quantity <> 'null'::jsonb then
        if jsonb_typeof(raw_quantity) <> 'number' then
          raise exception 'Quantidade inicial invalida';
        end if;
        if raw_quantity::text::numeric not in (1, 2, 3) then raise exception 'Quantidade inicial invalida'; end if;
        if source->'consolidatedQueue' = 'true'::jsonb then initial_qty := raw_quantity::text::numeric::integer; end if;
      end if;
    end if;
  end if;
  if p_submit then
    if p_quantity is distinct from initial_qty then raise exception 'Valor alterado; atualize a fatura'; end if;
    if p_plan_table is null or p_plan_table not in ('amigos_pix_config', 'amigos_configuracoes')
      or coalesce(p_checkout_url, '') = '' then raise exception 'Checkout nao configurado'; end if;
    execute format('select setting_value from public.%I where setting_name = $1 for share', p_plan_table)
      into plans using 'payment_plans';
    if btrim(plans->(initial_qty * 5)::text->>'checkout_url') is distinct from p_checkout_url then
      raise exception 'Checkout alterado; atualize a fatura';
    end if;
    insert into public.amigos_retro_checkout_envios(queue_id, revision, email, account_generation, quantity)
    values (p_id, p_revision, p_email, p_generation, initial_qty)
    on conflict (queue_id, revision) do nothing;
    inserted := found;
    if not inserted and not exists (
      select 1 from public.amigos_retro_checkout_envios e
      where e.queue_id = p_id and e.revision = p_revision and e.email = p_email
        and e.account_generation = p_generation and e.quantity = initial_qty
    ) then raise exception 'Envio existente exige revisao'; end if;
  end if;
  return jsonb_build_object('quantity', initial_qty, 'duplicate', p_submit and not inserted);
end;
$$;

create or replace function public.amigos_retro_checkout_envios_ativos()
returns jsonb language sql security invoker set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.queue_id, 'revision', e.revision, 'quantity', e.quantity,
    'submittedAt', e.submitted_at
  )), '[]'::jsonb)
  from public.amigos_retro_checkout_envios e
  join public.amigos_fila_operacional f on f.id = e.queue_id and f.revision = e.revision
    and f.active and f.stage = 'retro' and f.email = e.email
    and f.account_generation = e.account_generation
$$;

revoke all on function public.amigos_retro_checkout_enviar(uuid,bigint,text,text,boolean,integer,text,text)
  from public, anon, authenticated;
revoke all on function public.amigos_retro_checkout_envios_ativos() from public, anon, authenticated;
grant execute on function public.amigos_retro_checkout_enviar(uuid,bigint,text,text,boolean,integer,text,text) to service_role;
grant execute on function public.amigos_retro_checkout_envios_ativos() to service_role;
notify pgrst, 'reload schema';
commit;
