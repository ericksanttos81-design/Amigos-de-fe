-- Somente em banco de teste vazio, após a migração de retroalimentação manual.
begin;
do $test$
declare
  quantity integer;
  result jsonb;
  state jsonb;
  entry jsonb;
  total numeric;
begin
  if exists (select 1 from public.amigos_usuarios) or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige usuários e caixa vazios';
  end if;
  if public.amigos_regra_retro_manual() is distinct from true then raise exception 'Migração incompleta'; end if;
  alter table public.amigos_caixa disable trigger amigos_retro_manual_proteger_caixa;
  if public.amigos_regra_retro_manual() is distinct from false then raise exception 'Proteção ausente não foi detectada'; end if;
  alter table public.amigos_caixa enable trigger amigos_retro_manual_proteger_caixa;
  for quantity in 1..3 loop
    begin
      insert into public.amigos_usuarios (email, name, user_data) values
        ('first@example.test', 'Primeiro', jsonb_build_object('state', jsonb_build_object(
          'balance', 0, 'cycleReentries', '[]'::jsonb, 'cycleDeletions', '[]'::jsonb,
          'positionPurchases', jsonb_build_array(jsonb_build_object(
            'id', 'first', 'status', 'aprovado', 'unitValue', 5, 'quantity', quantity,
            'approvedAt', 1, 'balanceCredited', false, 'consolidatedQueue', true, 'queueOrigin', 'initial'))))),
        ('second@example.test', 'Segundo', jsonb_build_object('state', jsonb_build_object(
          'balance', 0, 'cycleReentries', '[]'::jsonb, 'cycleDeletions', '[]'::jsonb,
          'positionPurchases', jsonb_build_array(jsonb_build_object(
            'id', 'second', 'status', 'aprovado', 'unitValue', 5, 'quantity', 1,
            'approvedAt', 2, 'balanceCredited', false, 'queueOrigin', 'initial')))));
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
        values (pg_catalog.gen_random_uuid(), 'entrada', quantity * 1500, 'Teste', now(), now());
      begin
        perform public.amigos_aprovar_fila_inicial_manual('second@example.test', 'second', 0, 2);
        raise exception 'A segunda posição foi aprovada antes da primeira';
      exception when raise_exception then
        if sqlerrm not like 'Somente a primeira%' then raise; end if;
      end;
      result := public.amigos_aprovar_fila_inicial_manual('first@example.test', 'first', 0, 1);
      state := result->'state';
      entry := state->'cycleReentries'->0;
      if result->'duplicate' is distinct from 'false'::jsonb
        or (state->>'balance')::numeric <> 5 * quantity
        or state->'positionPurchases'->0->'cycleDepartures' <> '[0]'::jsonb
        or entry->'manualRetro' is distinct from 'true'::jsonb
        or public.amigos_retro_manual_reserva_total() <> quantity * 500 then
        raise exception 'Crédito ou reserva da fila inicial inválidos';
      end if;
      result := public.amigos_aprovar_fila_inicial_manual('first@example.test', 'first', 0, 1);
      if result->'duplicate' is distinct from 'true'::jsonb then raise exception 'Repetição da fila inicial inválida'; end if;
      begin
        update public.amigos_usuarios set user_data =
          jsonb_set(user_data, '{state,positionPurchases,0,quantity}', '4'::jsonb)
          where email = 'first@example.test';
        raise exception 'Origem da reserva foi alterada';
      exception when raise_exception then
        if sqlerrm not like '%reserva%' and sqlerrm not like '%consolidada%' then raise; end if;
      end;
      begin
        update public.amigos_usuarios set user_data =
          jsonb_set(user_data, '{state,cycleReentries,0,stage3Approved}', 'true'::jsonb, true)
          where email = 'first@example.test';
        raise exception 'Aprovação antiga ignorou o fluxo manual';
      exception when raise_exception then
        if sqlerrm not like '%aprovação manual%' then raise; end if;
      end;
      begin
        delete from public.amigos_usuarios where email = 'first@example.test';
        raise exception 'Conta com reserva foi excluída';
      exception when raise_exception then
        if sqlerrm not like 'Conclua ou revise%' then raise; end if;
      end;
      begin
        insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
          values (pg_catalog.gen_random_uuid(), 'saida', quantity * 501, 'Teste', now(), now());
        raise exception 'A reserva foi consumida';
      exception when raise_exception then
        if sqlerrm not like 'A saída consumiria%' then raise; end if;
      end;
      result := public.amigos_aprovar_retro_manual('first@example.test', entry->>'id', (entry->>'approvedAt')::bigint);
      state := result->'state';
      if result->'duplicate' is distinct from 'false'::jsonb
        or (state->>'balance')::numeric <> 15 * quantity
        or jsonb_array_length(state->'cycleReentries') <> 1
        or state->'cycleReentries'->0->'stage3Approved' is distinct from 'true'::jsonb
        or public.amigos_retro_manual_reserva_total() <> 0 then
        raise exception 'Crédito ou saída da retroalimentação inválidos';
      end if;
      select sum(case when type = 'entrada' then amount_cents else -amount_cents end) into total from public.amigos_caixa;
      if total <> 0 then raise exception 'Contabilização do caixa inválida'; end if;
      result := public.amigos_aprovar_retro_manual('first@example.test', entry->>'id', (entry->>'approvedAt')::bigint);
      if result->'duplicate' is distinct from 'true'::jsonb then raise exception 'Repetição da retroalimentação inválida'; end if;
      insert into public.amigos_usuarios (email, name, user_data) values
        ('ten@example.test', 'Dez', jsonb_build_object('state', jsonb_build_object(
          'balance', 0, 'positionPurchases', jsonb_build_array(jsonb_build_object(
            'id', 'ten', 'unitValue', 10, 'quantity', 1, 'status', 'aprovado', 'approvedAt', 3)),
          'cycleReentries', jsonb_build_array(jsonb_build_object(
            'id', 'ten-retro', 'sourceType', 'purchase', 'sourceId', 'ten', 'sourcePositionIndex', 0,
            'unitValue', 10, 'quantity', 1, 'approvedAt', 4, 'cycleApproved', false)))));
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
        values (pg_catalog.gen_random_uuid(), 'entrada', 2000, 'Teste dez', now(), now());
      update public.amigos_usuarios set user_data =
        jsonb_set(jsonb_set(user_data, '{state,balance}', '20'::jsonb),
          '{state,cycleReentries,0,stage3Approved}', 'true'::jsonb, true)
        where email = 'ten@example.test';
      select user_data->'state' into state from public.amigos_usuarios where email = 'ten@example.test';
      if (state->>'balance')::numeric <> 10 or jsonb_array_length(state->'cycleReentries') <> 2 then
        raise exception 'O tratamento existente de R$ 10 foi alterado';
      end if;
      raise sqlstate 'ZX001' using message = 'reverter cenário';
    exception when sqlstate 'ZX001' then
      null;
    end;
  end loop;
  begin
    update public.amigos_caixa_configuracao set separado_10 = true where id = true;
    insert into public.amigos_usuarios (email, name, user_data) values
      ('separate@example.test', 'Separado', jsonb_build_object('state', jsonb_build_object(
        'balance', 0, 'cycleReentries', '[]'::jsonb, 'cycleDeletions', '[]'::jsonb,
        'positionPurchases', jsonb_build_array(jsonb_build_object(
          'id', 'separate', 'status', 'aprovado', 'unitValue', 5, 'quantity', 1,
          'approvedAt', 1, 'balanceCredited', false, 'queueOrigin', 'initial')))));
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values (pg_catalog.gen_random_uuid(), 'entrada', 1000, 'Teste dez', now(), now(), 10),
        (pg_catalog.gen_random_uuid(), 'entrada', 1000, 'Teste cinco', now(), now(), 5);
    result := public.amigos_aprovar_fila_inicial_manual('separate@example.test', 'separate', 0, 1);
    entry := result->'state'->'cycleReentries'->0;
    begin
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
        values (pg_catalog.gen_random_uuid(), 'saida', 1, 'Teste cinco', now(), now(), 5);
      raise exception 'Saída geral consumiu reservas';
    exception when raise_exception then
      if sqlerrm not like 'A saída consumiria%' then raise; end if;
    end;
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values (pg_catalog.gen_random_uuid(), 'saida', 1000, 'Teste dez', now(), now(), 10);
    begin
      perform public.amigos_aprovar_retro_manual('separate@example.test', entry->>'id', (entry->>'approvedAt')::bigint);
      raise exception 'Retroalimentação sem complemento foi aprovada';
    exception when raise_exception then
      if sqlerrm not like 'Caixa insuficiente%' then raise; end if;
    end;
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, cycle_unit_value)
      values (pg_catalog.gen_random_uuid(), 'entrada', 500, 'Teste cinco', now(), now(), 5);
    result := public.amigos_aprovar_retro_manual('separate@example.test', entry->>'id', (entry->>'approvedAt')::bigint);
    if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Reserva separada inválida'; end if;
    raise sqlstate 'ZX001' using message = 'reverter cenário';
  exception when sqlstate 'ZX001' then
    null;
  end;
  insert into public.amigos_usuarios (email, name, user_data) values
    ('legacy@example.test', 'Legado', jsonb_build_object('state', jsonb_build_object(
      'balance', 0, 'cycleReentries', '[]'::jsonb, 'cycleDeletions', '[]'::jsonb,
      'positionPurchases', jsonb_build_array(jsonb_build_object(
        'id', 'legacy', 'status', 'aprovado', 'unitValue', 5, 'quantity', 2,
        'approvedAt', 1, 'balanceCredited', false, 'queueOrigin', 'initial')))));
  begin
    perform public.amigos_aprovar_fila_inicial_manual('legacy@example.test', 'legacy', 0, 1);
    raise exception 'Vagas legadas foram processadas sem revisão';
  exception when raise_exception then
    if sqlerrm not like 'Vagas históricas%' then raise; end if;
  end;
end;
$test$;
rollback;
