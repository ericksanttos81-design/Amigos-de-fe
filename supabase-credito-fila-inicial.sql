-- Executar apos supabase-caixa-fila-operacional.sql. Testar em banco isolado.
-- Pare todos os servidores, faca backup e implante este SQL e o backend juntos.
-- Servidores com copias anteriores ao credito devem ser reiniciados antes de gravar.
begin;

do $validation$
begin
  if to_regprocedure('public.amigos_fila_operacional_mover_com_caixa(uuid,bigint,text)') is null
    or to_regprocedure('public.amigos_fila_operacional_mover_com_credito(uuid,bigint,text)') is not null
    or to_regprocedure('public.amigos_proteger_credito_fila_inicial()') is not null then
    raise exception 'Migracao de caixa ausente ou migracao de credito ja instalada';
  end if;
  if strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_fila_operacional_mover_com_caixa(uuid,bigint,text)'::regprocedure),
      'amigos_fila_operacional_mover_sem_caixa') = 0
    or strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_fila_operacional_mover_com_caixa(uuid,bigint,text)'::regprocedure),
      'approval_ref') = 0 then
    raise exception 'Funcao de caixa da fila incompativel; revise antes de continuar';
  end if;
  if exists (select 1 from public.amigos_usuarios
      where coalesce(user_data->'state', '{}'::jsonb) ? 'operationalCreditVersion') then
    raise exception 'Chave de versao de credito ja utilizada; revise antes de continuar';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and not tgisinternal and tgenabled in ('O', 'A')
      and (tgtype::integer & 2) <> 0 and (tgtype::integer & 16) <> 0
      and tgname >= 'zzzz_amigos_proteger_credito_fila_inicial'
  ) then raise exception 'Revise a ordem dos gatilhos de usuarios antes de instalar'; end if;
end;
$validation$;

create function public.amigos_proteger_credito_fila_inicial()
returns trigger language plpgsql security invoker set search_path = ''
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

create trigger zzzz_amigos_proteger_credito_fila_inicial
  before update on public.amigos_usuarios
  for each row execute function public.amigos_proteger_credito_fila_inicial();

create function public.amigos_fila_operacional_mover_com_credito(
  p_id uuid, p_revision bigint, p_stage text
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  item record;
  moved jsonb;
  purchase jsonb;
  source_count bigint;
  cash_amount bigint;
  balance numeric;
  saved_state jsonb;
begin
  perform 1 from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuracao do caixa nao encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  perform pg_catalog.pg_advisory_xact_lock(887562450002::bigint);
  perform public.amigos_fila_operacional_sincronizar();
  select f.*, u.user_data into item
  from public.amigos_fila_operacional f
  join public.amigos_usuarios u on lower(btrim(u.email)) = f.email
    and coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), '') = f.account_generation
  where f.id = p_id and f.active;
  if not found then raise exception 'Posicao ou proprietario nao encontrado'; end if;

  if p_stage = 'initial' and item.unit_value = 5 and item.stage = 'initial'
    and item.revision = p_revision and p_revision = 0 and item.source_type = 'purchase' then
    select count(*), (array_agg(value))[1] into source_count, purchase
    from jsonb_array_elements(coalesce(item.user_data->'state'->'positionPurchases', '[]'::jsonb))
    where value->>'id' = item.source_id;
    if source_count <> 1 or purchase->'balanceCredited' is distinct from 'false'::jsonb
      or coalesce(purchase->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(item.source_index) then
      raise exception 'Esta posicao possui credito anterior ou exige revisao';
    end if;
  end if;

  moved := public.amigos_fila_operacional_mover_com_caixa(p_id, p_revision, p_stage);
  if moved->'duplicate' not in ('true'::jsonb, 'false'::jsonb) or moved->'duplicate' is null then
    raise exception 'Resposta invalida da movimentacao';
  end if;
  if p_stage <> 'initial' or item.unit_value <> 5 then
    return moved || jsonb_build_object('unitValue', item.unit_value);
  end if;

  if moved->'duplicate' = 'false'::jsonb then
    select amount_cents into cash_amount from public.amigos_caixa
      where approval_ref = 'operational:' || p_id::text || ':' || p_revision::text;
    if cash_amount is null or cash_amount not in (500, 1000, 1500) then
      raise exception 'Valor inicial da posicao exige revisao';
    end if;
    if jsonb_typeof(item.user_data->'state'->'balance') is distinct from 'number' then
      raise exception 'Saldo invalido';
    end if;
    balance := (item.user_data->'state'->>'balance')::numeric;
    if balance < 0 or balance * 100 <> trunc(balance * 100)
      or balance * 100 + cash_amount > 9007199254740991 then
      raise exception 'Saldo invalido';
    end if;
    perform pg_catalog.set_config('amigos.credito_fila_inicial', '1', true);
    update public.amigos_usuarios
      set user_data = jsonb_set(user_data, '{state,balance}', to_jsonb(balance + cash_amount / 100.0))
      where lower(btrim(email)) = item.email
        and coalesce(nullif(btrim(user_data->>'accountGeneration'), ''), '') = item.account_generation
      returning user_data->'state' into saved_state;
    if not found then raise exception 'Proprietario da posicao nao encontrado'; end if;
    perform pg_catalog.set_config('amigos.credito_fila_inicial', '0', true);
    select user_data->'state' into saved_state from public.amigos_usuarios
      where lower(btrim(email)) = item.email
        and coalesce(nullif(btrim(user_data->>'accountGeneration'), ''), '') = item.account_generation;
    if jsonb_typeof(saved_state->'balance') is distinct from 'number'
      or (saved_state->>'balance')::numeric is distinct from balance + cash_amount / 100.0 then
      raise exception 'O saldo salvo difere do credito aprovado';
    end if;
  else
    select user_data->'state' into saved_state from public.amigos_usuarios
      where lower(btrim(email)) = item.email
        and coalesce(nullif(btrim(user_data->>'accountGeneration'), ''), '') = item.account_generation;
  end if;
  if jsonb_typeof(saved_state->'operationalCreditVersion') is distinct from 'string' then
    raise exception 'Aprovacao anterior a migracao exige conciliacao';
  end if;
  return moved || jsonb_build_object('unitValue', item.unit_value, 'ownerEmail', item.email,
    'accountGeneration', item.account_generation, 'state', saved_state);
end;
$$;

revoke all on function public.amigos_proteger_credito_fila_inicial()
  from public, anon, authenticated, service_role;
revoke all on function public.amigos_fila_operacional_mover_com_caixa(uuid, bigint, text)
  from public, anon, authenticated, service_role;
revoke all on function public.amigos_fila_operacional_mover(uuid, bigint, text)
  from public, anon, authenticated, service_role;
revoke all on function public.amigos_fila_operacional_mover_com_credito(uuid, bigint, text)
  from public, anon, authenticated;
grant execute on function public.amigos_fila_operacional_mover_com_credito(uuid, bigint, text)
  to service_role;
notify pgrst, 'reload schema';
commit;
