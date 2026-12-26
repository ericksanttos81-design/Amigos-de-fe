-- Executar somente em banco de teste vazio, após supabase-automatico-preservar-bloqueio.sql.
begin;
do $test$
declare
  mode text;
  result jsonb;
  data jsonb;
  block jsonb := '{"active":true,"id":"existing","sourceType":"purchase","sourceId":"initial","positionIndex":0,"approvedAt":1,"unitValue":5,"quantity":1,"amount":5}';
  plan jsonb := '{"qrCodeSrc":"https://example.test/qr","copyPasteCode":"pix","checkout_url":"https://example.test/checkout"}';
begin
  if exists (select 1 from public.amigos_usuarios) or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige usuários e caixa vazios';
  end if;
  insert into public.amigos_pix_config (setting_name, setting_value) values
    ('payment_plans', jsonb_build_object('5', plan, '10', plan));
  foreach mode in array array['legacy', 'separated', 'stage3', 'consolidated', 'consolidated-next', 'ten', 'ten-stage3'] loop
    update public.amigos_caixa_configuracao set automatico = true, separado_10 = mode <> 'legacy',
      automatico_10 = mode in ('ten', 'ten-stage3') where id = true;
    data := jsonb_build_object('balance', 0, 'needsNextCycle', mode in ('separated', 'consolidated-next'),
      'manualCycleBlock', block, 'cycleDeletions', '[]'::jsonb,
      'positionPurchases', jsonb_build_array(jsonb_build_object(
        'id', 'initial', 'unitValue', case when mode in ('ten', 'ten-stage3') then 10 else 5 end,
        'quantity', 1, 'status', 'aprovado', 'approvedAt', 1, 'balanceCredited', false
      ) || case when mode in ('stage3', 'consolidated', 'consolidated-next', 'ten-stage3') then
        jsonb_build_object('cycleApprovals', jsonb_build_array(0), 'cycleDepartures', jsonb_build_array(0),
          'consolidatedQueue', mode in ('consolidated', 'consolidated-next')) else '{}'::jsonb end),
      'cycleReentries', case when mode in ('stage3', 'consolidated', 'consolidated-next', 'ten-stage3') then
        jsonb_build_array(jsonb_build_object('id', 'reentry', 'sourceType', 'purchase', 'sourceId', 'initial',
          'sourcePositionIndex', 0, 'unitValue', case when mode = 'ten-stage3' then 10 else 5 end,
          'quantity', 1, 'approvedAt', 2, 'cycleApproved', false))
        else '[]'::jsonb end);
    if mode in ('separated', 'consolidated-next') then data := data - 'manualCycleBlock'; end if;
    insert into public.amigos_usuarios (email, name, user_data)
      values ('blocked@example.test', 'Bloqueado', jsonb_build_object('state', data));
    if mode in ('ten', 'ten-stage3') then
      insert into public.amigos_usuarios (email, name, user_data)
      select 'other' || n || '@example.test', 'Outro', jsonb_build_object('state', jsonb_build_object(
        'balance', 0, 'positionPurchases', jsonb_build_array(jsonb_build_object('id', 'other' || n,
          'unitValue', 10, 'quantity', 1, 'status', 'aprovado', 'approvedAt', n + 10, 'balanceCredited', false)),
        'cycleReentries', '[]'::jsonb)) from generate_series(1, 2) n;
    end if;
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values (pg_catalog.gen_random_uuid(), 'entrada', 1500, 'Saldo inicial', now(), now(),
        case when mode in ('ten', 'ten-stage3') then 10 else null end);
    if mode = 'ten' then
      result := public.amigos_caixa_dez_passo_v2('blocked@example.test', 'purchase', 'initial', 0, 1, null, null, true);
      if result->>'status' is distinct from 'attention' then raise exception 'A aprovação manual deve continuar bloqueada: %', result; end if;
      result := public.amigos_caixa_dez_passo_v2('blocked@example.test', 'purchase', 'initial', 0, 1, null, null, false);
    elsif mode = 'ten-stage3' then
      result := public.amigos_caixa_dez_passo_v2('blocked@example.test', 'reentry', 'reentry', 0, 2, 'amigos_pix_config', plan, false);
      if result->>'status' is distinct from 'insufficient' then raise exception 'Saldo insuficiente não respeitado: %', result; end if;
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
        values (pg_catalog.gen_random_uuid(), 'entrada', 500, 'Complemento', now(), now(), 10);
      result := public.amigos_caixa_dez_passo_v2('blocked@example.test', 'reentry', 'reentry', 0, 2, 'amigos_pix_config', plan, false);
    elsif mode in ('consolidated', 'consolidated-next') then
      result := public.amigos_etapa3_consolidada_automatica(
        'blocked@example.test', 'reentry', 2, 'stage3:new', 'amigos_pix_config', plan);
    elsif mode = 'stage3' then
      result := public.amigos_caixa_separado_passo(
        'blocked@example.test', 'reentry', 'reentry', 0, 2, 'amigos_pix_config', plan, 5);
    elsif mode = 'legacy' then
      result := public.amigos_caixa_automatico_passo(
        'blocked@example.test', 'purchase', 'initial', 0, 1, null, null);
    else
      result := public.amigos_caixa_separado_passo(
        'blocked@example.test', 'purchase', 'initial', 0, 1, null, null, 5);
    end if;
    if result->>'status' is distinct from 'processed' then raise exception '%: posição não processada: %', mode, result; end if;
    if result->'state'->'manualCycleBlock' is distinct from data->'manualCycleBlock'
      or result->'state'->'needsNextCycle' is distinct from data->'needsNextCycle' then
      raise exception '%: bloqueio alterado: %', mode, result;
    end if;
    if (select coalesce(sum(amount_cents), 0) from public.amigos_caixa where type = 'saida')
      <> (case when mode = 'ten-stage3' then 2000
          when mode in ('stage3', 'consolidated', 'consolidated-next', 'ten') then 1000 else 500 end) then
      raise exception '%: saída de caixa incorreta', mode;
    end if;
    delete from public.amigos_usuarios;
    delete from public.amigos_caixa_dez_lancamentos;
    delete from public.amigos_caixa;
  end loop;
end;
$test$;
rollback;
