-- Somente em banco de teste vazio, após a migração de checkout manual.
begin;
do $test$
declare
  quantity integer;
  separated boolean;
  state jsonb;
  result jsonb;
  block_id text;
  payment jsonb;
  definition text;
begin
  if exists (select 1 from public.amigos_usuarios) or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige usuários e caixa vazios';
  end if;
  if public.amigos_regra_retro_checkout_manual() is distinct from true then
    raise exception 'Migração de checkout manual incompleta';
  end if;
  definition := pg_catalog.pg_get_functiondef('public.amigos_aprovar_retro_manual(text,text,bigint)'::regprocedure);
  execute replace(definition, 'perform public.amigos_atualizar_bloqueio_ciclo',
    'perform public.amigos_atualizar_bloqueio_ciclo_invalido');
  if public.amigos_regra_retro_checkout_manual() is distinct from false then
    raise exception 'Alteração da proteção não foi detectada';
  end if;
  execute definition;
  foreach separated in array array[false, true] loop
    for quantity in 1..3 loop
      begin
      update public.amigos_caixa_configuracao set separado_10 = separated where id = true;
      insert into public.amigos_usuarios (email, name, user_data) values
        ('first@example.test', 'Primeiro', jsonb_build_object(
          'accountGeneration', pg_catalog.gen_random_uuid()::text,
          'state', jsonb_build_object('balance', 5 * quantity, 'cycleDeletions', '[]'::jsonb,
            'positionPurchases', jsonb_build_array(jsonb_build_object(
              'id', 'first', 'unitValue', 5, 'quantity', quantity, 'status', 'aprovado', 'approvedAt', 1,
              'balanceCredited', false, 'consolidatedQueue', true, 'queueOrigin', 'initial',
              'cycleApprovals', '[0]'::jsonb, 'cycleDepartures', '[0]'::jsonb)),
            'cycleReentries', jsonb_build_array(jsonb_build_object(
              'id', 'retro-first', 'sourceType', 'purchase', 'sourceId', 'first', 'sourcePositionIndex', 0,
              'unitValue', 5, 'quantity', quantity, 'approvedAt', 2, 'cycleApproved', false, 'manualRetro', true))))),
        ('second@example.test', 'Segundo', jsonb_build_object(
          'accountGeneration', pg_catalog.gen_random_uuid()::text,
          'state', jsonb_build_object('balance', 5, 'needsNextCycle', false, 'cycleDeletions', '[]'::jsonb,
            'positionPurchases', jsonb_build_array(jsonb_build_object(
              'id', 'second', 'unitValue', 5, 'quantity', 1, 'status', 'aprovado', 'approvedAt', 1,
              'balanceCredited', false, 'queueOrigin', 'initial',
              'cycleApprovals', '[0]'::jsonb, 'cycleDepartures', '[0]'::jsonb)),
            'cycleReentries', jsonb_build_array(jsonb_build_object(
              'id', 'retro-second', 'sourceType', 'purchase', 'sourceId', 'second', 'sourcePositionIndex', 0,
              'unitValue', 5, 'quantity', 1, 'approvedAt', 3, 'cycleApproved', false, 'manualRetro', true)))));
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
        values (pg_catalog.gen_random_uuid(), 'entrada', 1500 * quantity + 1000, 'Teste', now(), now());
      begin
        perform public.amigos_aprovar_retro_manual('second@example.test', 'retro-second', 3);
        raise exception 'A segunda posição foi aprovada';
      exception when raise_exception then
        if sqlerrm not like 'Somente a primeira%' then raise; end if;
      end;
      result := public.amigos_aprovar_retro_manual('first@example.test', 'retro-first', 2);
      state := result->'state';
      block_id := state->'manualCycleBlock'->>'id';
      if result->'duplicate' is distinct from 'false'::jsonb
        or (state->>'balance')::numeric <> 15 * quantity
        or state->'cycleReentries'->0->'stage3Approved' is distinct from 'true'::jsonb
        or block_id not like 'stage3:%'
        or state->'manualCycleBlock'->'active' is distinct from 'true'::jsonb
        or (state->'manualCycleBlock'->>'amount')::integer <> 5 * quantity then
        raise exception 'Crédito ou bloqueio inválido';
      end if;
      result := public.amigos_aprovar_retro_manual('first@example.test', 'retro-first', 2);
      if result->'duplicate' is distinct from 'true'::jsonb
        or result->'state'->'manualCycleBlock'->>'id' is distinct from block_id
        or (result->'state'->>'balance')::numeric <> 15 * quantity then
        raise exception 'Aprovação duplicada alterou o estado';
      end if;
      update public.amigos_usuarios set user_data =
        jsonb_set(user_data, '{state,needsNextCycle}', 'true'::jsonb, true)
      where email = 'second@example.test';
      begin
        perform public.amigos_aprovar_retro_manual('second@example.test', 'retro-second', 3);
        raise exception 'Usuário bloqueado foi aprovado';
      exception when raise_exception then
        if sqlerrm not like '%bloqueio pendente%' then raise; end if;
      end;
      update public.amigos_usuarios set user_data = jsonb_set(user_data, '{state,positionPurchases}',
        user_data->'state'->'positionPurchases' || jsonb_build_array(jsonb_build_object(
          'id', 'refused', 'unitValue', 5, 'quantity', 1, 'paymentQuantity', quantity,
          'cycleUnlockBlockId', block_id, 'queueOrigin', 'cycle', 'status', 'pendente')))
      where email = 'first@example.test';
      update public.amigos_usuarios set user_data =
        jsonb_set(user_data, '{state,positionPurchases,1,status}', '"rejeitado"'::jsonb)
      where email = 'first@example.test';
      update public.amigos_usuarios set user_data = jsonb_set(user_data, '{state,positionPurchases}',
        user_data->'state'->'positionPurchases' || jsonb_build_array(jsonb_build_object(
          'id', 'accepted', 'unitValue', 5, 'quantity', 1, 'paymentQuantity', quantity,
          'cycleUnlockBlockId', block_id, 'queueOrigin', 'cycle', 'status', 'pendente')))
      where email = 'first@example.test';
      payment := jsonb_build_object('id', pg_catalog.gen_random_uuid(), 'amount_cents', 500 * quantity,
        'description', 'Teste', 'occurred_at', now(), 'created_at', now());
      result := public.amigos_aprovar_compra_desbloquear('first@example.test', 'accepted', 'pendente',
        to_jsonb(15 * quantity), to_jsonb(15 * quantity), 4, payment);
      select user_data->'state' into state from public.amigos_usuarios where email = 'first@example.test';
      if result->'block'->'active' is distinct from 'false'::jsonb
        or state->'positionPurchases'->1->>'status' is distinct from 'rejeitado'
        or state->'positionPurchases'->2->>'status' is distinct from 'aprovado'
        or (state->>'balance')::numeric <> 15 * quantity then
        raise exception 'Recusa, reenvio ou desbloqueio inválido';
      end if;
      result := public.amigos_aprovar_retro_manual('first@example.test', 'retro-first', 2);
      if result->'duplicate' is distinct from 'true'::jsonb
        or result->'state'->'manualCycleBlock'->'active' is distinct from 'false'::jsonb
        or (result->'state'->>'balance')::numeric <> 15 * quantity then
        raise exception 'Repetição após desbloqueio alterou o estado';
      end if;
      raise sqlstate 'ZX001' using message = 'reverter cenário';
      exception when sqlstate 'ZX001' then
        null;
      end;
    end loop;
  end loop;
end;
$test$;
rollback;
