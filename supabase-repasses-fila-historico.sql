-- Teste em banco isolado. Pare todos os servidores e faca backup antes da implantacao.
-- Requer as migracoes de caixa, saques e credito das duas etapas.
-- Implante este arquivo e o backend atualizado juntos; aprovacoes anteriores nao sao convertidas.
-- Aprovar confirma Pix feito fora do sistema: registra o valor do caixa sem creditar saldo.
begin;

do $validation$
begin
  if to_regprocedure('public.amigos_fila_operacional_mover_com_caixa(uuid,bigint,text)') is null
    or to_regprocedure('public.amigos_fila_operacional_mover_com_credito_v2(uuid,bigint,text)') is null
    or to_regprocedure('public.amigos_proteger_credito_fila_inicial()') is null
    or to_regprocedure('public.amigos_preservar_saques_simulados()') is null
    or to_regclass('public.amigos_creditos_retro_operacional') is null then
    raise exception 'Migracoes de fila, credito ou saques ausentes';
  end if;
  if to_regprocedure('public.amigos_fila_operacional_mover_com_repasse(uuid,bigint,text,bigint)') is not null then
    raise exception 'Migracao de repasses ja instalada';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_preservar_saques_simulados'
      and tgfoid = 'public.amigos_preservar_saques_simulados()'::regprocedure
      and not tgisinternal and tgenabled in ('O', 'A')
  ) or not exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'zzzz_amigos_proteger_credito_fila_inicial'
      and tgfoid = 'public.amigos_proteger_credito_fila_inicial()'::regprocedure
      and not tgisinternal and tgenabled in ('O', 'A')
  ) then raise exception 'Protecoes de historico ou versao ausentes'; end if;
  if has_function_privilege('service_role',
       'public.amigos_fila_operacional_mover_com_caixa(uuid,bigint,text)', 'execute')
    or has_function_privilege('service_role',
       'public.amigos_fila_operacional_mover_com_credito(uuid,bigint,text)', 'execute') then
    raise exception 'Funcoes antigas de movimentacao ainda estao acessiveis';
  end if;
end;
$validation$;

create function public.amigos_fila_operacional_mover_com_repasse(
  p_id uuid, p_revision bigint, p_stage text, p_expected_amount_cents bigint
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  item record;
  moved jsonb;
  purchase jsonb;
  source_count bigint;
  amount bigint;
  records jsonb;
  withdrawal jsonb;
  saved_state jsonb;
  ref text;
  record_id text;
  event_time timestamptz;
begin
  if p_id is null or p_revision is null or p_revision < 0
    or p_stage is null or p_stage not in ('initial', 'retro')
    or p_expected_amount_cents is null or p_expected_amount_cents < 1 then
    raise exception 'Identificacao ou valor da aprovacao invalido';
  end if;
  perform 1 from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuracao do caixa nao encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  perform pg_catalog.pg_advisory_xact_lock(887562450002::bigint);
  perform public.amigos_fila_operacional_sincronizar();
  select f.*, u.user_data, u.pix_key into item
  from public.amigos_fila_operacional f
  join public.amigos_usuarios u on lower(btrim(u.email)) = f.email
    and coalesce(nullif(btrim(u.user_data->>'accountGeneration'), ''), '') = f.account_generation
  where f.id = p_id and f.active
  for update of u;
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

  ref := 'operational:' || p_id::text || ':' || p_revision::text;
  record_id := 'operational-' || p_id::text || '-' || p_revision::text;
  moved := public.amigos_fila_operacional_mover_com_caixa(p_id, p_revision, p_stage);
  if moved->'duplicate' not in ('true'::jsonb, 'false'::jsonb) or moved->'duplicate' is null then
    raise exception 'Resposta invalida da movimentacao';
  end if;
  select amount_cents, occurred_at into amount, event_time from public.amigos_caixa where approval_ref = ref;
  if amount is null or amount <> p_expected_amount_cents then
    raise exception 'Valor contabilizado alterado; atualize a fila antes de aprovar';
  end if;
  records := coalesce(nullif(item.user_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  if jsonb_typeof(records) <> 'array' then raise exception 'Historico de saques invalido'; end if;
  select value into withdrawal from jsonb_array_elements(records) where value->>'id' = record_id;
  if moved->'duplicate' = 'true'::jsonb then
    if withdrawal is null or withdrawal->>'approvalRef' is distinct from ref
      or (withdrawal->>'amountCents')::bigint is distinct from amount then
      raise exception 'Aprovacao anterior exige conciliacao';
    end if;
    saved_state := item.user_data->'state';
  else
    if withdrawal is not null then raise exception 'Lancamento da aprovacao ja existe'; end if;
    if item.unit_value = 5 and
      ((p_stage = 'initial' and amount not in (500, 1000, 1500)) or
       (p_stage = 'retro' and amount not in (1000, 2000, 3000))) then
      raise exception 'Valor da posicao exige revisao';
    end if;
    if p_stage = 'retro' and item.unit_value = 5 then
      insert into public.amigos_creditos_retro_operacional(position_id, revision, email, account_generation, amount_cents)
      values (p_id, p_revision, item.email, item.account_generation, amount);
    end if;
    withdrawal := jsonb_build_object(
      'id', record_id, 'approvalRef', ref, 'filaItemId', p_id::text, 'revision', p_revision,
      'origin', case when p_stage = 'initial' then 'fila_inicial' else 'retroalimentacao' end,
      'amount', amount::numeric / 100, 'amountCents', amount,
      'fee', 0, 'netAmount', amount::numeric / 100,
      'pixKey', coalesce(nullif(item.pix_key, 'null'::jsonb), item.user_data->'pixKey'),
      'status', 'pago', 'simulated', false, 'createdAt', event_time, 'processedAt', event_time
    );
    records := records || jsonb_build_array(withdrawal);
    perform pg_catalog.set_config('amigos.credito_fila_inicial', '1', true);
    update public.amigos_usuarios
      set user_data = jsonb_set(user_data, '{withdrawals}', records, true)
      where lower(btrim(email)) = item.email
        and coalesce(nullif(btrim(user_data->>'accountGeneration'), ''), '') = item.account_generation
      returning user_data->'state' into saved_state;
    if not found then raise exception 'Proprietario da posicao nao encontrado'; end if;
    perform pg_catalog.set_config('amigos.credito_fila_inicial', '0', true);
  end if;
  return moved || jsonb_build_object('unitValue', item.unit_value, 'ownerEmail', item.email,
    'accountGeneration', item.account_generation, 'state', saved_state,
    'withdrawals', records, 'withdrawal', withdrawal);
end;
$$;

revoke all on function public.amigos_fila_operacional_mover_com_credito_v2(uuid,bigint,text)
  from public, anon, authenticated, service_role;
revoke all on function public.amigos_fila_operacional_mover_com_repasse(uuid,bigint,text,bigint)
  from public, anon, authenticated;
grant execute on function public.amigos_fila_operacional_mover_com_repasse(uuid,bigint,text,bigint) to service_role;
notify pgrst, 'reload schema';
commit;
