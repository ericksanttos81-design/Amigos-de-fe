-- Somente em banco de teste vazio, apos as migracoes da fila e dos creditos.
begin;
create function public.amigos_teste_rejeitar_saldo()
returns trigger language plpgsql as $$
begin
  if current_setting('amigos.teste_rejeitar_saldo', true) = '1' then
    raise exception 'Falha de persistencia simulada';
  end if;
  return new;
end;
$$;
create trigger zzzzz_amigos_teste_rejeitar_saldo before update on public.amigos_usuarios
for each row execute function public.amigos_teste_rejeitar_saldo();
do $test$
declare
  quantity integer;
  n integer;
  test_email text;
  item public.amigos_fila_operacional%rowtype;
  response jsonb;
  balance_before numeric;
  cash_count bigint;
  version_before text;
begin
  if exists (select 1 from public.amigos_usuarios)
    or exists (select 1 from public.amigos_fila_operacional)
    or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige banco isolado vazio';
  end if;
  if has_function_privilege('service_role',
       'public.amigos_fila_operacional_mover_com_credito(uuid,bigint,text)', 'execute')
    or not has_function_privilege('service_role',
       'public.amigos_fila_operacional_mover_com_credito_v2(uuid,bigint,text)', 'execute')
    or has_table_privilege('service_role', 'public.amigos_creditos_retro_operacional', 'insert') then
    raise exception 'Permissoes de credito incorretas';
  end if;
  insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
    values (pg_catalog.gen_random_uuid(), 'entrada', 100000, 'Teste', now(), now());
  for quantity in 1..3 loop
    test_email := 'grupo-' || quantity || '@example.test';
    insert into public.amigos_usuarios (email, name, user_data)
    values (test_email, test_email, jsonb_build_object('accountGeneration', 'teste',
      'state', jsonb_build_object('balance', 12, 'cycleReentries', '[]'::jsonb,
        'cycleDeletions', '[]'::jsonb, 'positionPurchases', jsonb_build_array(jsonb_build_object(
          'id', 'grupo-' || quantity, 'unitValue', 5, 'quantity', quantity,
          'status', 'aprovado', 'approvedAt', quantity, 'consolidatedQueue', true,
          'balanceCredited', false)))));
  end loop;
  insert into public.amigos_usuarios (email, name, user_data)
  values ('individual@example.test', 'Individual', jsonb_build_object('accountGeneration', 'teste',
    'state', jsonb_build_object('balance', 12, 'cycleReentries', '[]'::jsonb,
      'cycleDeletions', '[]'::jsonb, 'positionPurchases', jsonb_build_array(jsonb_build_object(
        'id', 'individual', 'unitValue', 5, 'quantity', 2, 'status', 'aprovado',
        'approvedAt', 4, 'balanceCredited', false)))));
  perform public.amigos_fila_operacional_sincronizar();
  for quantity in 1..3 loop
    test_email := 'grupo-' || quantity || '@example.test';
    select * into item from public.amigos_fila_operacional where email = test_email;
    perform public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'initial');
    select * into item from public.amigos_fila_operacional where id = item.id;
    execute 'set local role service_role';
    response := public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'retro');
    execute 'reset role';
    if response->'duplicate' is distinct from 'false'::jsonb
      or (response->'state'->>'balance')::numeric <> 12 + quantity * 15
      or not exists (select 1 from public.amigos_fila_operacional where id = item.id and stage = 'initial')
      or not exists (select 1 from public.amigos_caixa where approval_ref =
        'operational:' || item.id::text || ':' || item.revision::text and amount_cents = quantity * 1000) then
      raise exception 'Credito agrupado incorreto: %', response;
    end if;
    version_before := response->'state'->>'operationalCreditVersion';
    response := public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'retro');
    if response->'duplicate' is distinct from 'true'::jsonb
      or (response->'state'->>'balance')::numeric <> 12 + quantity * 15
      or response->'state'->>'operationalCreditVersion' is distinct from version_before then
      raise exception 'Repeticao duplicou o credito: %', response;
    end if;
  end loop;
  for n in 1..2 loop
    select * into item from public.amigos_fila_operacional
      where email = 'individual@example.test' and stage = 'initial' order by queue_order limit 1;
    perform public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'initial');
    select * into item from public.amigos_fila_operacional where id = item.id;
    response := public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'retro');
    if (response->'state'->>'balance')::numeric <> 12 + n * 15 then
      raise exception 'Posicao individual nao creditou R$ 10: %', response;
    end if;
  end loop;

  select * into item from public.amigos_fila_operacional where stage = 'initial' order by queue_order limit 1;
  perform public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'initial');
  select * into item from public.amigos_fila_operacional where id = item.id;
  select (user_data->'state'->>'balance')::numeric into balance_before from public.amigos_usuarios where email = item.email;
  select count(*) into cash_count from public.amigos_caixa;
  perform set_config('amigos.teste_rejeitar_saldo', '1', true);
  begin
    perform public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'retro');
    raise exception 'Falha de persistencia foi ignorada';
  exception when raise_exception then
    if sqlerrm <> 'Falha de persistencia simulada' then raise; end if;
  end;
  perform set_config('amigos.teste_rejeitar_saldo', '0', true);
  if (select count(*) from public.amigos_caixa) <> cash_count
    or (select (user_data->'state'->>'balance')::numeric from public.amigos_usuarios where email = item.email) <> balance_before
    or not exists (select 1 from public.amigos_fila_operacional
      where id = item.id and stage = 'retro' and revision = item.revision)
    or exists (select 1 from public.amigos_creditos_retro_operacional
      where position_id = item.id and revision = item.revision) then
    raise exception 'Falha de credito deixou alteracoes parciais';
  end if;
  perform public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'retro');
  select (user_data->'state'->>'balance')::numeric into balance_before from public.amigos_usuarios where email = item.email;
  begin
    perform public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'retro');
    raise exception 'Movimento historico foi creditado';
  exception when raise_exception then
    if sqlerrm <> 'Aprovacao anterior a migracao exige conciliacao' then raise; end if;
  end;
  if (select (user_data->'state'->>'balance')::numeric from public.amigos_usuarios where email = item.email) <> balance_before then
    raise exception 'Tentativa historica alterou saldo';
  end if;

  insert into public.amigos_usuarios (email, name, user_data)
  values ('reentry@example.test', 'Retorno', jsonb_build_object('accountGeneration', 'teste',
    'state', jsonb_build_object('balance', 12, 'cycleDeletions', '[]'::jsonb,
      'positionPurchases', jsonb_build_array(jsonb_build_object('id', 'raiz', 'unitValue', 5,
        'quantity', 1, 'status', 'aprovado', 'approvedAt', 5, 'balanceCredited', false)),
      'cycleReentries', jsonb_build_array(jsonb_build_object('id', 'retorno', 'unitValue', 5,
        'quantity', 1, 'sourceType', 'purchase', 'sourceId', 'raiz', 'sourcePositionIndex', 0,
        'approvedAt', 6, 'cycleApproved', false, 'stage3Approved', false)))));
  perform public.amigos_fila_operacional_sincronizar();
  select * into item from public.amigos_fila_operacional
    where email = 'reentry@example.test' and source_type = 'reentry';
  perform public.amigos_fila_operacional_mover_com_credito_v2(item.id, item.revision, 'retro');
  select count(*) into cash_count from public.amigos_caixa;
  perform set_config('amigos.retro_manual', '1', true);
  begin
    update public.amigos_usuarios set user_data =
      jsonb_set(jsonb_set(user_data, '{state,balance}', '32'::jsonb),
        '{state,cycleReentries,0,stage3Approved}', 'true'::jsonb)
      where email = 'reentry@example.test';
    raise exception 'Fluxo antigo duplicou credito';
  exception when raise_exception then
    if sqlerrm <> 'Esta posicao ja foi aprovada na retroalimentacao' then raise; end if;
  end;
  perform set_config('amigos.retro_manual', '0', true);
  if (select count(*) from public.amigos_caixa) <> cash_count
    or (select (user_data->'state'->>'balance')::numeric from public.amigos_usuarios
      where email = 'reentry@example.test') <> 22 then
    raise exception 'Fluxo antigo alterou o saldo ou caixa';
  end if;
end;
$test$;
rollback;
