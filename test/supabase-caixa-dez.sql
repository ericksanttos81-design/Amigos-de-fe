-- Somente em PostgreSQL isolado, após instalar os scripts de Caixa e supabase-caixa-dez.sql.
begin;
do $$
declare
  summary jsonb;
  result jsonb;
  payment jsonb := jsonb_build_object(
    'id', '00000000-0000-4000-8000-000000000002', 'amount_cents', 2000,
    'description', 'Compra de teste', 'occurred_at', now(), 'created_at', now()
  );
begin
  insert into public.amigos_usuarios (email, name, user_data) values
    ('five-test@example.com', 'Cinco', '{"state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"five","unitValue":5,"quantity":1,"status":"aprovado","approvedAt":1,"balanceCredited":false}],"cycleReentries":[]}}'),
    ('ten-test@example.com', 'Dez', '{"state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"old-ten","unitValue":10,"quantity":1,"status":"aprovado","approvedAt":2,"balanceCredited":false},{"id":"new-ten","unitValue":10,"quantity":2,"status":"pendente"}],"cycleReentries":[]}}');
  insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
    values ('00000000-0000-4000-8000-000000000001', 'entrada', 1000, 'Anterior', now(), now(), 10);
  perform public.amigos_configurar_caixa_dez(true);
  summary := public.amigos_caixa_resumo();
  if summary->>'tenEntriesCents' <> '0' then raise exception 'Reserva inicial não é zero: %', summary; end if;

  perform public.amigos_aprovar_compra_sem_credito('ten-test@example.com', 'new-ten', 'pendente', '0'::jsonb, '0'::jsonb, 3, payment);
  insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, purchase_id, cycle_unit_value)
    values ('00000000-0000-4000-8000-000000000003', 'entrada', 2000, 'Duplicada', now(), now(), 'new-ten', 10)
    on conflict (purchase_id) where purchase_id is not null do nothing;
  summary := public.amigos_caixa_resumo();
  if summary->>'totalEntriesCents' <> '3000' or summary->>'tenEntriesCents' <> '2000' then
    raise exception 'Entrada duplicada ou reserva incorreta: %', summary;
  end if;
  update public.amigos_caixa_configuracao set automatico = true where id = true;
  result := public.amigos_caixa_automatico_passo('five-test@example.com', 'purchase', 'five', 0, 1, null, null);
  if result->>'status' <> 'processed' then raise exception 'Automático de R$ 5 não processou: %', result; end if;
  result := public.amigos_caixa_automatico_passo('five-test@example.com', 'reentry',
    result->'state'->'cycleReentries'->0->>'id', 0,
    (result->'state'->'cycleReentries'->0->>'approvedAt')::bigint, null, null);
  if result->>'status' <> 'insufficient' then raise exception 'A reserva não foi protegida do automático de R$ 5: %', result; end if;

  perform pg_catalog.set_config('amigos.cash_automatic', '1', true);
  perform pg_catalog.set_config('amigos.cash_separated', '5', true);
  begin
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values ('00000000-0000-4000-8000-000000000004', 'saida', 1000, 'Proteção', now(), now(), 5);
    raise exception 'A reserva foi usada pelo ciclo de R$ 5';
  exception when others then
    if sqlerrm <> 'Saldo disponível insuficiente para o ciclo' then raise; end if;
  end;
  perform pg_catalog.set_config('amigos.cash_automatic', '', true);
  perform pg_catalog.set_config('amigos.cash_separated', '', true);
  result := public.amigos_caixa_separado_passo('ten-test@example.com', 'purchase', 'old-ten', 0, 2, null, null, 10);
  if result->>'status' <> 'processed' then raise exception 'Automático de R$ 10 não processou: %', result; end if;
  result := public.amigos_caixa_separado_passo('ten-test@example.com', 'purchase', 'new-ten', 0, 3, null, null, 10);
  if result->>'status' <> 'insufficient' then raise exception 'Valor da compra de duas posições incorreto: %', result; end if;
  summary := public.amigos_caixa_resumo();
  if summary->>'totalEntriesCents' <> '3000' or summary->>'totalExitsCents' <> '1500'
     or summary->>'tenEntriesCents' <> '2000' or summary->>'tenExitsCents' <> '1000' then
    raise exception 'Caixa geral ou reserva incorreta: %', summary;
  end if;
  if (select count(*) from public.amigos_caixa where cycle_unit_value = 10 and type = 'saida') <> 1 then
    raise exception 'Saída duplicada ou sem origem';
  end if;
  delete from public.amigos_caixa where id is not null;
  if exists (select 1 from public.amigos_caixa_dez_lancamentos) then
    raise exception 'Reset deixou lançamentos separados órfãos';
  end if;
end;
$$;
rollback;

begin;
do $$
declare
  result jsonb;
  summary jsonb;
  plan jsonb := '{"qrCodeSrc":"https://example.com/qr10.png","copyPasteCode":"pix-10"}';
  payment jsonb := jsonb_build_object(
    'id', '00000000-0000-4000-8000-000000000005', 'amount_cents', 2000,
    'description', 'Compra de teste', 'occurred_at', now(), 'created_at', now()
  );
begin
  insert into public.amigos_usuarios (email, name, user_data) values
    ('stage-test@example.com', 'Etapa', '{"state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"source","unitValue":10,"quantity":1,"status":"aprovado","approvedAt":1,"balanceCredited":false,"cycleApprovals":[0],"cycleDepartures":[0]}],"cycleReentries":[{"id":"reentry","sourceType":"purchase","sourceId":"source","sourcePositionIndex":0,"unitValue":10,"quantity":1,"approvedAt":2,"cycleApproved":false}]}}'),
    ('fund-test@example.com', 'Entrada', '{"state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"fund","unitValue":10,"quantity":2,"status":"pendente"}],"cycleReentries":[]}}');
  insert into public.amigos_pix_config (setting_name, setting_value)
    values ('payment_plans', jsonb_build_object('10', plan))
    on conflict (setting_name) do update set setting_value = excluded.setting_value;
  perform public.amigos_configurar_caixa_dez(true);
  perform public.amigos_aprovar_compra_sem_credito('fund-test@example.com', 'fund', 'pendente', '0'::jsonb, '0'::jsonb, 3, payment);
  result := public.amigos_caixa_separado_passo('stage-test@example.com', 'reentry', 'reentry', 0, 2, 'amigos_pix_config', plan, 10);
  if result->>'status' <> 'processed' or (result->'state'->>'balance')::numeric <> 20
     or result->'state'->'manualCycleBlock'->'active' is distinct from 'true'::jsonb then
    raise exception 'Etapa 3 de R$ 10 inválida: %', result;
  end if;
  result := public.amigos_caixa_separado_passo('stage-test@example.com', 'reentry', 'reentry', 0, 2, 'amigos_pix_config', plan, 10);
  if result->>'status' = 'processed' then raise exception 'Etapa 3 foi processada duas vezes'; end if;
  summary := public.amigos_caixa_resumo();
  if summary->>'tenEntriesCents' <> '2000' or summary->>'tenExitsCents' <> '2000'
     or summary->>'totalExitsCents' <> '2000' then raise exception 'Saída da etapa 3 incorreta: %', summary; end if;
end;
$$;
rollback;
