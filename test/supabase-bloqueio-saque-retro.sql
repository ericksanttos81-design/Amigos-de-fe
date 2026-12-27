-- Somente em banco de teste vazio, apos as migracoes de fila, saques e bloqueio.
begin;
do $test$
declare
  person text;
  positions jsonb;
  pix jsonb;
  withdrawal jsonb;
  result jsonb;
  head public.amigos_fila_operacional%rowtype;
begin
  if exists (select 1 from public.amigos_usuarios)
    or exists (select 1 from public.amigos_fila_operacional) then
    raise exception 'O teste exige banco isolado vazio';
  end if;
  if has_function_privilege('service_role',
       'public.amigos_solicitar_saque_simulado(text,numeric,jsonb,jsonb)', 'execute')
    or not has_function_privilege('service_role',
       'public.amigos_solicitar_saque_com_bloqueio_retro(text,numeric,jsonb,jsonb)', 'execute') then
    raise exception 'Permissoes de saque incorretas';
  end if;

  for person in select unnest(array['a', 'b', 'c']) loop
    pix := jsonb_build_object('type', 'email', 'value', person || '@example.test');
    positions := case person
      when 'a' then '[{"id":"a5-1","unitValue":5,"approvedAt":1},{"id":"a5-2","unitValue":5,"approvedAt":3},{"id":"a10","unitValue":10,"approvedAt":5}]'::jsonb
      when 'b' then '[{"id":"b5","unitValue":5,"approvedAt":2}]'::jsonb
      else '[{"id":"c10","unitValue":10,"approvedAt":4}]'::jsonb end;
    insert into public.amigos_usuarios(email, name, pix_key, user_data)
    values (person || '@example.test', person, pix, jsonb_build_object(
      'pixKey', pix, 'withdrawals', '[{"id":"old","amountCents":3000}]'::jsonb,
      'state', jsonb_build_object('balance', 100, 'positionPurchases', '[]'::jsonb,
        'cycleReentries', positions, 'cycleDeletions', '[]'::jsonb)));
  end loop;

  pix := '{"type":"email","value":"a@example.test"}'::jsonb;
  withdrawal := jsonb_build_object('id', 'new', 'amountCents', 3000, 'amount', 30,
    'fee', 1.8, 'netAmount', 28.2, 'pixKey', pix, 'status', 'pendente', 'simulated', true);
  result := public.amigos_solicitar_saque_com_bloqueio_retro('a@example.test', 100, pix, withdrawal);
  if result->>'error' is distinct from 'WITHDRAWAL_RETRO_BLOCKED' then raise exception 'Cabeca R$5 nao bloqueada'; end if;
  result := public.amigos_solicitar_saque_com_bloqueio_retro('c@example.test', 100, pix, withdrawal);
  if result->>'error' is distinct from 'WITHDRAWAL_RETRO_BLOCKED' then raise exception 'Cabeca R$10 nao bloqueada'; end if;
  if (select user_data->'state'->>'balance' from public.amigos_usuarios where email = 'a@example.test') <> '100'
    or (select jsonb_array_length(user_data->'withdrawals') from public.amigos_usuarios where email = 'a@example.test') <> 1 then
    raise exception 'Saque bloqueado alterou dados financeiros';
  end if;

  select * into head from public.amigos_fila_operacional
    where email = 'a@example.test' and unit_value = 5 and stage = 'retro'
    order by queue_order limit 1;
  perform public.amigos_fila_operacional_mover(head.id, head.revision, head.stage);
  result := public.amigos_solicitar_saque_com_bloqueio_retro('b@example.test', 100, pix, withdrawal);
  if result->>'error' is distinct from 'WITHDRAWAL_RETRO_BLOCKED' then raise exception 'Nova cabeca nao bloqueada'; end if;
  result := public.amigos_solicitar_saque_com_bloqueio_retro('a@example.test', 100, pix, withdrawal);
  if result->'duplicate' is distinct from 'false'::jsonb or (result->>'balance')::numeric <> 70 then
    raise exception 'Saque depois da aprovacao falhou: %', result;
  end if;
  result := public.amigos_solicitar_saque_com_bloqueio_retro('a@example.test', 100, pix, withdrawal);
  if result->'duplicate' is distinct from 'true'::jsonb then raise exception 'Saque repetido nao detectado'; end if;
  if (select jsonb_array_length(user_data->'withdrawals') from public.amigos_usuarios where email = 'a@example.test') <> 2
    or (select user_data->'withdrawals'->0->>'id' from public.amigos_usuarios where email = 'a@example.test') <> 'old' then
    raise exception 'Historico financeiro alterado incorretamente';
  end if;
end;
$test$;
rollback;
