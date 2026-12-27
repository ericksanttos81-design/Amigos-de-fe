-- Somente em banco de teste vazio, apos as migracoes da fila, caixa e credito.
begin;
do $test$
declare
  quantity integer;
  test_email text;
  item public.amigos_fila_operacional%rowtype;
  response jsonb;
  initial_data jsonb;
  value_before numeric;
  exit_count bigint;
begin
  if exists (select 1 from public.amigos_usuarios)
    or exists (select 1 from public.amigos_fila_operacional)
    or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige banco isolado vazio';
  end if;
  if has_function_privilege('service_role',
       'public.amigos_fila_operacional_mover_com_caixa(uuid,bigint,text)', 'execute')
    or not has_function_privilege('service_role',
       'public.amigos_fila_operacional_mover_com_credito(uuid,bigint,text)', 'execute') then
    raise exception 'Permissoes de movimentacao incorretas';
  end if;
  insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
    values (pg_catalog.gen_random_uuid(), 'entrada', 6000, 'Teste', now(), now());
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
  insert into public.amigos_usuarios (email, name, user_data)
  values ('dez@example.test', 'Dez', jsonb_build_object('accountGeneration', 'teste',
    'state', jsonb_build_object('balance', 12, 'cycleReentries', '[]'::jsonb,
      'cycleDeletions', '[]'::jsonb, 'positionPurchases', jsonb_build_array(jsonb_build_object(
        'id', 'dez', 'unitValue', 10, 'quantity', 1, 'status', 'aprovado',
        'approvedAt', 5, 'balanceCredited', false)))));
  insert into public.amigos_usuarios (email, name, user_data)
  values ('insuficiente@example.test', 'Insuficiente', jsonb_build_object('accountGeneration', 'teste',
    'state', jsonb_build_object('balance', 12, 'cycleReentries', '[]'::jsonb,
      'cycleDeletions', '[]'::jsonb, 'positionPurchases', jsonb_build_array(jsonb_build_object(
        'id', 'insuficiente', 'unitValue', 5, 'quantity', 1, 'status', 'aprovado',
        'approvedAt', 6, 'balanceCredited', false)))));
  insert into public.amigos_usuarios (email, name, user_data)
  values ('legacy@example.test', 'Anterior', jsonb_build_object('accountGeneration', 'teste',
    'state', jsonb_build_object('balance', 12, 'cycleReentries', '[]'::jsonb,
      'cycleDeletions', '[]'::jsonb, 'positionPurchases', jsonb_build_array(jsonb_build_object(
        'id', 'legacy', 'unitValue', 5, 'quantity', 1, 'status', 'aprovado',
        'approvedAt', 7, 'balanceCredited', true)))));
  perform public.amigos_fila_operacional_sincronizar();

  for quantity in 1..3 loop
    test_email := 'grupo-' || quantity || '@example.test';
    select * into item from public.amigos_fila_operacional where email = test_email;
    select user_data into initial_data from public.amigos_usuarios where email = test_email;
    response := public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'initial');
    if response->'duplicate' is distinct from 'false'::jsonb
      or (response->'state'->>'balance')::numeric <> 12 + 5 * quantity then
      raise exception 'Credito agrupado incorreto: %', response;
    end if;
    if ((response->'state') - 'balance'::text - 'operationalCreditVersion'::text) is distinct from
      ((initial_data->'state') - 'balance'::text - 'operationalCreditVersion'::text) then
      raise exception 'Aprovacao alterou outros dados da conta';
    end if;
    if not exists (select 1 from public.amigos_fila_operacional where id = item.id and stage = 'retro') then
      raise exception 'Posicao nao chegou a retroalimentacao';
    end if;
    begin
      perform pg_catalog.set_config('amigos.retro_manual', '1', true);
      update public.amigos_usuarios set user_data =
        jsonb_set(user_data, '{state,positionPurchases,0,cycleApprovals}', '[0]'::jsonb, true)
        where email = test_email;
      raise exception 'Fluxo antigo duplicou aprovacao';
    exception when raise_exception then
      if sqlerrm <> 'Esta posicao ja esta na retroalimentacao' then raise; end if;
    end;
    response := public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'initial');
    if response->'duplicate' is distinct from 'true'::jsonb
      or (response->'state'->>'balance')::numeric <> 12 + 5 * quantity then
      raise exception 'Repeticao duplicou credito';
    end if;
    begin
      update public.amigos_usuarios set user_data = initial_data where email = test_email;
      raise exception 'Copia antiga foi aceita';
    exception when raise_exception then
      if sqlerrm = 'Copia antiga foi aceita' then raise; end if;
    end;
    if quantity = 1 then
      select * into item from public.amigos_fila_operacional where email = test_email;
      response := public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'retro');
      if response->'duplicate' is distinct from 'false'::jsonb
        or (select (user_data->'state'->>'balance')::numeric from public.amigos_usuarios where email = test_email) <> 17 then
        raise exception 'Aprovacao da retroalimentacao alterou saldo';
      end if;
    end if;
  end loop;

  for quantity in 1..2 loop
    select * into item from public.amigos_fila_operacional
      where email = 'individual@example.test' and stage = 'initial' order by queue_order limit 1;
    response := public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'initial');
    if (response->'state'->>'balance')::numeric <> 12 + 5 * quantity then
      raise exception 'Posicao individual nao creditou R$ 5';
    end if;
  end loop;
  select * into item from public.amigos_fila_operacional where email = 'dez@example.test';
  response := public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'initial');
  if response->'unitValue' is distinct from '10'::jsonb or response ? 'state'
    or (select (user_data->'state'->>'balance')::numeric from public.amigos_usuarios where email = 'dez@example.test') <> 12 then
    raise exception 'Fila de R$ 10 foi alterada';
  end if;

  select * into item from public.amigos_fila_operacional where email = 'insuficiente@example.test';
  select count(*) into exit_count from public.amigos_caixa where type = 'saida';
  if exit_count <> 7 then raise exception 'Lancamentos inesperados no caixa'; end if;
  select (user_data->'state'->>'balance')::numeric into value_before
    from public.amigos_usuarios where email = 'insuficiente@example.test';
  begin
    perform public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'initial');
    raise exception 'Caixa insuficiente foi aceito';
  exception when raise_exception then
    if sqlerrm = 'Caixa insuficiente foi aceito' then raise; end if;
  end;
  if (select count(*) from public.amigos_caixa where type = 'saida') <> exit_count
    or (select (user_data->'state'->>'balance')::numeric from public.amigos_usuarios where email = 'insuficiente@example.test') <> value_before
    or not exists (select 1 from public.amigos_fila_operacional where id = item.id and stage = 'initial' and revision = item.revision) then
    raise exception 'Falha de caixa deixou alteracoes parciais';
  end if;
  insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
    values (pg_catalog.gen_random_uuid(), 'entrada', 500, 'Teste', now(), now());
  perform public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'initial');
  select * into item from public.amigos_fila_operacional where email = 'legacy@example.test';
  select count(*) into exit_count from public.amigos_caixa where type = 'saida';
  begin
    perform public.amigos_fila_operacional_mover_com_credito(item.id, item.revision, 'initial');
    raise exception 'Credito historico foi repetido';
  exception when raise_exception then
    if sqlerrm = 'Credito historico foi repetido' then raise; end if;
  end;
  if (select count(*) from public.amigos_caixa where type = 'saida') <> exit_count
    or (select (user_data->'state'->>'balance')::numeric from public.amigos_usuarios where email = 'legacy@example.test') <> 12
    or not exists (select 1 from public.amigos_fila_operacional where id = item.id and stage = 'initial') then
    raise exception 'Credito historico alterado';
  end if;
end;
$test$;
rollback;
