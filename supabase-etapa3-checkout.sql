-- Execute apenas em banco de teste vazio após supabase-etapa3-checkout.sql.
begin;
do $test$
declare
  quantity integer;
  separated boolean;
  data jsonb;
  result jsonb;
  plan jsonb;
  payment jsonb;
  block_id text;
begin
  if exists (select 1 from public.amigos_usuarios) or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige usuários e caixa vazios';
  end if;
  if public.amigos_regra_etapa3_checkout() is distinct from true then raise exception 'Migração incompleta'; end if;
  alter table public.amigos_usuarios disable trigger amigos_preservar_checkout_etapa3;
  if public.amigos_regra_etapa3_checkout() is distinct from false then raise exception 'Gatilho ausente não detectado'; end if;
  alter table public.amigos_usuarios enable trigger amigos_preservar_checkout_etapa3;
  foreach separated in array array[false, true] loop
    for quantity in 1..3 loop
      begin
        block_id := 'stage3:test-' || quantity;
        plan := jsonb_build_object('checkout_url', 'https://example.test/checkout');
        insert into public.amigos_configuracoes (setting_name, setting_value)
        values ('payment_plans', jsonb_build_object('paymentPlans', jsonb_build_object((5 * quantity)::text, plan)))
        on conflict (setting_name) do update set setting_value = excluded.setting_value;
        update public.amigos_caixa_configuracao set automatico = true, separado_10 = separated;
        insert into public.amigos_usuarios (email, name, user_data)
        values ('owner@example.test', 'Teste', jsonb_build_object('email', 'owner@example.test', 'state',
          jsonb_build_object('balance', 5 * quantity, 'needsNextCycle', false, 'cycleDeletions', '[]'::jsonb,
            'positionPurchases', jsonb_build_array(jsonb_build_object(
              'id', 'main', 'unitValue', 5, 'quantity', quantity, 'status', 'aprovado',
              'approvedAt', 1, 'balanceCredited', false, 'consolidatedQueue', true,
              'cycleApprovals', '[0]'::jsonb, 'cycleDepartures', '[0]'::jsonb)),
            'cycleReentries', jsonb_build_array(jsonb_build_object(
              'id', 'reentry', 'sourceType', 'purchase', 'sourceId', 'main', 'sourcePositionIndex', 0,
              'unitValue', 5, 'quantity', quantity, 'approvedAt', 2, 'cycleApproved', false)))));
        result := public.amigos_etapa3_consolidada_automatica(
          'owner@example.test', 'reentry', 2, block_id, 'amigos_configuracoes', plan);
        if result->>'status' is distinct from 'insufficient' then raise exception 'Não aguardou caixa'; end if;
        insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
        values (pg_catalog.gen_random_uuid(), 'entrada', 1000 * quantity, 'Teste', now(), now(), 5);
        result := public.amigos_etapa3_consolidada_automatica(
          'owner@example.test', 'reentry', 2, block_id, 'amigos_configuracoes', plan);
        if result->>'status' is distinct from 'processed'
          or (result->'state'->>'balance')::numeric <> 15 * quantity
          or result->'state'->'cycleReentries'->0->'stage3Approved' is distinct from 'true'::jsonb
          or result->'state'->'manualCycleBlock'->>'id' is distinct from block_id then
          raise exception 'Crédito ou bloqueio inválido';
        end if;
        result := public.amigos_etapa3_consolidada_automatica(
          'owner@example.test', 'reentry', 2, block_id, 'amigos_configuracoes', plan);
        if result->>'status' = 'processed' then raise exception 'Etapa 3 duplicada'; end if;
        update public.amigos_usuarios set user_data = jsonb_set(user_data, '{state,positionPurchases}',
          user_data->'state'->'positionPurchases' || jsonb_build_array(jsonb_build_object(
            'id', 'unlock', 'unitValue', 5, 'quantity', 1, 'paymentQuantity', quantity,
            'cycleUnlockBlockId', block_id, 'status', 'pendente')))
        where email = 'owner@example.test';
        begin
          update public.amigos_usuarios set user_data = jsonb_set(user_data, '{state,positionPurchases}',
            user_data->'state'->'positionPurchases' || jsonb_build_array(jsonb_build_object(
              'id', 'duplicate', 'unitValue', 5, 'quantity', 1, 'paymentQuantity', quantity,
              'cycleUnlockBlockId', block_id, 'status', 'pendente')))
          where email = 'owner@example.test';
          raise exception 'Solicitação duplicada foi aceita';
        exception when raise_exception then
          if sqlerrm <> 'Já existe solicitação pendente para este bloqueio' then raise; end if;
        end;
        begin
          update public.amigos_usuarios set user_data = jsonb_set(user_data, '{state,positionPurchases}',
            jsonb_build_array(user_data->'state'->'positionPurchases'->0))
          where email = 'owner@example.test';
          raise exception 'Solicitação foi sobrescrita';
        exception when raise_exception then
          if sqlerrm <> 'Não é permitido sobrescrever a solicitação de desbloqueio' then raise; end if;
        end;
        payment := jsonb_build_object('id', pg_catalog.gen_random_uuid(), 'amount_cents', 500 * quantity,
          'description', 'Pagamento declarado', 'occurred_at', now(), 'created_at', now());
        result := public.amigos_aprovar_compra_desbloquear('owner@example.test', 'unlock', 'pendente',
          to_jsonb(15 * quantity), to_jsonb(15 * quantity), 3, payment);
        select user_data->'state' into data from public.amigos_usuarios where email = 'owner@example.test';
        if result->'block'->'active' is distinct from 'false'::jsonb
          or data->'positionPurchases'->1->'consolidatedQueue' is distinct from 'true'::jsonb
          or (data->'positionPurchases'->1->>'quantity')::integer <> 1
          or (data->'positionPurchases'->1->>'paymentQuantity')::integer <> quantity
          or (data->>'balance')::numeric <> 15 * quantity then
          raise exception 'Desbloqueio ou nova vaga inválido';
        end if;
        result := public.amigos_excluir_posicao_ciclo('owner@example.test', 'purchase', 'unlock', 0, 3);
        if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Exclusão falhou'; end if;
        result := public.amigos_excluir_posicao_ciclo('owner@example.test', 'purchase', 'unlock', 0, 3);
        if result->'duplicate' is distinct from 'true'::jsonb then raise exception 'Exclusão duplicada'; end if;
        raise sqlstate 'ZX001' using message = 'reverter cenário';
      exception when sqlstate 'ZX001' then
        null;
      end;
    end loop;
  end loop;
  foreach separated in array array[false, true] loop
    begin
      update public.amigos_caixa_configuracao set automatico = true, separado_10 = separated;
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values (pg_catalog.gen_random_uuid(), 'entrada', 500, 'Teste', now(), now(), 5);
      insert into public.amigos_usuarios (email, name, user_data)
      values ('waiting@example.test', 'A', '{"email":"waiting@example.test","state":{"balance":15,"needsNextCycle":false,"positionPurchases":[{"id":"large","unitValue":5,"quantity":3,"status":"aprovado","approvedAt":1,"balanceCredited":false,"consolidatedQueue":true,"cycleApprovals":[0],"cycleDepartures":[0]}],"cycleReentries":[{"id":"waiting","sourceType":"purchase","sourceId":"large","sourcePositionIndex":0,"unitValue":5,"quantity":3,"approvedAt":2,"cycleApproved":false}]}}');
      insert into public.amigos_usuarios (email, name, user_data)
      select item.email, item.email, jsonb_build_object('email', item.email, 'state', jsonb_build_object(
        'balance', 0, 'needsNextCycle', false, 'cycleReentries', '[]'::jsonb,
        'positionPurchases', jsonb_build_array(jsonb_build_object('id', item.id, 'unitValue', 5,
          'quantity', 1, 'status', 'aprovado', 'approvedAt', item.stamp, 'balanceCredited', false, 'consolidatedQueue', true))))
      from (values ('buyer@example.test', 'eligible', 3), ('later-a@example.test', 'a', 4),
        ('later-b@example.test', 'b', 5)) item(email, id, stamp);
      result := public.amigos_caixa_automatico_passo(
        'buyer@example.test', 'purchase', 'eligible', 0, 3, 'amigos_configuracoes', null);
      if result->>'status' is distinct from 'processed' or (result->'state'->>'balance')::numeric <> 5 then
        raise exception 'Recompra elegível foi bloqueada pela etapa 3';
      end if;
      raise sqlstate 'ZX001' using message = 'reverter cenário';
    exception when sqlstate 'ZX001' then
      null;
    end;
  end loop;
end;
$test$;
rollback;
