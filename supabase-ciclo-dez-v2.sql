-- Executar somente em PostgreSQL isolado, após supabase-ciclo-dez-v2.sql.
begin;
do $$
declare
  result jsonb;
  summary jsonb;
  first_reentry jsonb;
  payment jsonb := jsonb_build_object('id', '10000000-0000-4000-8000-000000000001',
    'amount_cents', 2000, 'description', 'Pagamento', 'occurred_at', now(), 'created_at', now());
  user_data jsonb;
begin
  insert into public.amigos_usuarios (email, name, user_data) values
    ('v2-a@example.com', 'A', '{"state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"a","unitValue":10,"quantity":2,"status":"pendente"},{"id":"unlock","unitValue":10,"quantity":2,"status":"pendente"}],"cycleReentries":[]}}'),
    ('v2-b@example.com', 'B', '{"state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"b","unitValue":10,"quantity":1,"status":"pendente"}],"cycleReentries":[]}}');
  perform public.amigos_configurar_caixa_dez(true);
  perform public.amigos_configurar_caixa_dez(false);
  perform public.amigos_aprovar_compra_desbloquear('v2-a@example.com', 'a', 'pendente', '0'::jsonb, '0'::jsonb, 1, payment);
  result := public.amigos_caixa_dez_passo_v2('v2-a@example.com', 'purchase', 'a', 0, 1, null, null, true);
  if result->>'status' <> 'waiting' then raise exception 'Deveria aguardar duas vagas: %', result; end if;
  payment := payment || jsonb_build_object('id', '10000000-0000-4000-8000-000000000002', 'amount_cents', 1000);
  perform public.amigos_aprovar_compra_desbloquear('v2-b@example.com', 'b', 'pendente', '0'::jsonb, '0'::jsonb, 2, payment);
  result := public.amigos_caixa_dez_passo_v2('v2-a@example.com', 'purchase', 'a', 1, 1, null, null, true);
  if result->>'status' <> 'attention' then raise exception 'Fora de ordem foi aprovado: %', result; end if;
  result := public.amigos_caixa_dez_passo_v2('v2-a@example.com', 'purchase', 'a', 0, 1, null, null, true);
  if result->>'status' <> 'processed' or (result->'state'->>'balance')::numeric <> 10 then
    raise exception 'Etapa 2 da primeira vaga incorreta: %', result;
  end if;
  first_reentry := result->'state'->'cycleReentries'->0;
  result := public.amigos_caixa_dez_passo_v2('v2-a@example.com', 'purchase', 'a', 1, 1, null, null, true);
  if result->>'status' <> 'processed' or (result->'state'->>'balance')::numeric <> 20 then
    raise exception 'Etapa 2 da segunda vaga incorreta: %', result;
  end if;
  result := public.amigos_caixa_dez_passo_v2('v2-b@example.com', 'purchase', 'b', 0, 2, null, null, true);
  if result->>'status' <> 'processed' then raise exception 'Etapa 2 de B incorreta: %', result; end if;
  result := public.amigos_caixa_dez_passo_v2('v2-a@example.com', 'reentry',
    first_reentry->>'id', 0, (first_reentry->>'approvedAt')::bigint, null, null, true);
  if result->>'status' <> 'insufficient' then raise exception 'Reserva insuficiente não foi respeitada: %', result; end if;
  insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
    values ('10000000-0000-4000-8000-000000000003', 'entrada', 3000, 'Reserva', now(), now(), 10);
  result := public.amigos_caixa_dez_passo_v2('v2-a@example.com', 'reentry',
    first_reentry->>'id', 0, (first_reentry->>'approvedAt')::bigint, null, null, true);
  if result->>'status' <> 'processed' or (result->'state'->>'balance')::numeric <> 40
    or result->'state'->'manualCycleBlock'->'active' = 'true'::jsonb then
    raise exception 'Etapa 3 manual incorreta: %', result;
  end if;
  perform public.amigos_atualizar_bloqueio_ciclo('v2-a@example.com', jsonb_build_object(
    'id', 'block-v2', 'active', true, 'sourceType', 'reentry', 'sourceId', first_reentry->>'id',
    'positionIndex', 0, 'approvedAt', (first_reentry->>'approvedAt')::bigint,
    'unitValue', 10, 'quantity', 2, 'amount', 20));
  payment := payment || jsonb_build_object('id', '10000000-0000-4000-8000-000000000004', 'amount_cents', 2000);
  result := public.amigos_aprovar_compra_desbloquear('v2-a@example.com', 'unlock', 'pendente',
    '40'::jsonb, '40'::jsonb, 9999999999999, payment);
  if result->'block'->'active' is distinct from 'false'::jsonb or jsonb_array_length(result->'cycleDeletions') <> 1
    or result->'cycleDeletions'->0->>'sourceId' <> first_reentry->>'id' then
    raise exception 'Desbloqueio ou exclusão incorreta: %', result;
  end if;
  select u.user_data into user_data from public.amigos_usuarios u where email = 'v2-a@example.com';
  if user_data->'state'->'positionPurchases'->1->'singleCycleSlot' is distinct from 'true'::jsonb
    or (user_data->'state'->>'balance')::numeric <> 40 then
    raise exception 'A nova compra deve gerar uma vaga, sem crédito direto: %', user_data;
  end if;
  begin
    update public.amigos_usuarios u
    set user_data = jsonb_set(u.user_data, '{state,positionPurchases,1}', (u.user_data->'state'->'positionPurchases'->1) - 'singleCycleSlot')
    where u.email = 'v2-a@example.com';
    raise exception 'A vaga única pôde ser sobrescrita';
  exception when others then
    if sqlerrm <> 'Não é permitido sobrescrever a vaga de retorno do ciclo de R$ 10' then raise; end if;
  end;
  if exists (select 1 from public.amigos_usuarios u where u.email = 'v2-b@example.com'
    and jsonb_array_length(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) <> 0) then
    raise exception 'A exclusão afetou outro usuário';
  end if;
  summary := public.amigos_caixa_resumo();
  if summary->>'tenEntriesCents' <> '8000' or summary->>'tenExitsCents' <> '5000'
     or summary->>'totalEntriesCents' <> '8000' or summary->>'totalExitsCents' <> '5000' then
    raise exception 'Caixa ou reserva incorretos: %', summary;
  end if;
  insert into public.amigos_usuarios (email, name, user_data) values
    ('v2-five@example.com', 'Cinco', '{"state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"five","unitValue":5,"quantity":1,"status":"aprovado","approvedAt":1,"balanceCredited":false}],"cycleReentries":[]}}');
  update public.amigos_caixa_configuracao set automatico = true where id = true;
  result := public.amigos_caixa_separado_passo('v2-five@example.com', 'purchase', 'five', 0, 1, null, null, 5);
  if result->>'status' <> 'insufficient' then raise exception 'A reserva de R$ 10 não foi protegida: %', result; end if;
end;
$$;
rollback;
