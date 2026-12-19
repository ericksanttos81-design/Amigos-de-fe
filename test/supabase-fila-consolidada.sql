-- Execute apenas em um banco de teste vazio, após supabase-fila-consolidada.sql.
begin;
do $test$
declare
  mode text;
  quantity integer;
  email text;
  id text;
  stamp bigint;
  amount integer;
  entry jsonb;
  data jsonb;
  result jsonb;
begin
  if exists (select 1 from public.amigos_usuarios) or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige usuários e caixa vazios';
  end if;
  if public.amigos_regra_compra_consolidada() is distinct from true then
    raise exception 'A migração não foi detectada';
  end if;
  alter table public.amigos_usuarios disable trigger amigos_marcar_fila_consolidada;
  if public.amigos_regra_compra_consolidada() is distinct from false then
    raise exception 'A migração incompleta não foi detectada';
  end if;
  alter table public.amigos_usuarios enable trigger amigos_marcar_fila_consolidada;
  foreach mode in array array['manual', 'automatico', 'separado'] loop
    for quantity in 1..3 loop
      begin
        insert into public.amigos_usuarios (email, name, user_data)
        select item.email, item.email, jsonb_build_object('email', item.email, 'state', jsonb_build_object(
          'balance', 0, 'needsNextCycle', false, 'cycleReentries', '[]'::jsonb, 'cycleDeletions', '[]'::jsonb,
          'positionPurchases', item.purchases))
        from (values
          ('owner@example.test', jsonb_build_array(jsonb_build_object(
            'id', 'main', 'unitValue', 5, 'quantity', quantity, 'status', 'pendente'))),
          ('buyer@example.test', jsonb_build_array(
            jsonb_build_object('id', 'b1', 'unitValue', 5, 'quantity', 1, 'status', 'pendente'),
            jsonb_build_object('id', 'b2', 'unitValue', 5, 'quantity', 1, 'status', 'pendente'))),
          ('second@example.test', jsonb_build_array(jsonb_build_object(
            'id', 'c1', 'unitValue', 5, 'quantity', 1, 'status', 'pendente'))),
          ('bonus@example.test', jsonb_build_array(jsonb_build_object(
            'id', 'bonus', 'unitValue', 5, 'quantity', 1, 'status', 'aprovado',
            'approvedAt', 4, 'source', 'referral_bonus', 'balanceCredited', false)))
        ) as item(email, purchases);
        update public.amigos_caixa_configuracao set automatico = (mode <> 'manual'), separado_10 = (mode = 'separado');

        for email, id, stamp, amount in
          select * from (values
            ('owner@example.test', 'main', 1::bigint, quantity),
            ('buyer@example.test', 'b1', 2::bigint, 1),
            ('buyer@example.test', 'b2', 3::bigint, 1),
            ('second@example.test', 'c1', 5::bigint, 1)
          ) as steps(email, id, stamp, amount)
        loop
          entry := jsonb_build_object('id', pg_catalog.gen_random_uuid(), 'amount_cents', amount * 500,
            'description', 'Teste', 'occurred_at', now(), 'created_at', now());
          perform public.amigos_aprovar_compra_desbloquear(email, id, 'pendente', '0'::jsonb, '0'::jsonb, stamp, entry);
          if id = 'main' then
            select u.user_data->'state' into data from public.amigos_usuarios u where u.email = 'owner@example.test';
            if data->'balance' <> '0'::jsonb or data->'positionPurchases'->0->'consolidatedQueue' is distinct from 'true'::jsonb then
              raise exception 'A aprovação inicial não preservou saldo e vaga única';
            end if;
          end if;
          if id in ('main', 'b2') then
            if public.amigos_dois_compradores_posteriores('owner@example.test', 5, 1) then
              raise exception 'A recompra foi liberada antes de dois compradores distintos';
            end if;
            if mode <> 'manual' then
              result := public.amigos_caixa_automatico_passo(
                'owner@example.test', 'purchase', 'main', 0, 1, 'amigos_configuracoes', null);
              if result->>'status' is distinct from 'waiting' then raise exception 'Automático não aguardou'; end if;
            else
              begin
                perform public.amigos_aprovar_recompra_consolidada(
                  'owner@example.test', 'main', 1, pg_catalog.gen_random_uuid(), 100);
                raise exception 'A recompra manual foi liberada cedo';
              exception when raise_exception then
                if sqlerrm <> 'Aguarde dois novos compradores na fila' then raise; end if;
              end;
              begin
                perform public.amigos_aprovar_posicao_ciclo_sair_fila('owner@example.test', 'main', 0, 1, 0);
                raise exception 'A aprovação da fila creditou saldo';
              exception when raise_exception then
                if sqlerrm <> 'A compra deve ser processada na Etapa 2' then raise; end if;
              end;
              begin
                perform public.amigos_aprovar_recompra_ciclo_quantidade(
                  'owner@example.test', 'purchase', 'main', 0, 1, pg_catalog.gen_random_uuid(), 100);
                raise exception 'A recompra ignorou a trava';
              exception when raise_exception then
                if sqlerrm <> 'A compra deve ser processada na Etapa 2' then raise; end if;
              end;
            end if;
          end if;
        end loop;

        if mode = 'manual' then
          result := public.amigos_aprovar_recompra_consolidada(
            'owner@example.test', 'main', 1, pg_catalog.gen_random_uuid(), 100);
          if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Recompra não processada'; end if;
          result := public.amigos_aprovar_recompra_consolidada(
            'owner@example.test', 'main', 1, pg_catalog.gen_random_uuid(), 100);
          if result->'duplicate' is distinct from 'true'::jsonb then raise exception 'Recompra duplicada'; end if;
        else
          result := public.amigos_caixa_automatico_passo(
            'owner@example.test', 'purchase', 'main', 0, 1, 'amigos_configuracoes', null);
          if result->>'status' is distinct from 'processed' then raise exception 'Automático não processou'; end if;
          result := public.amigos_caixa_automatico_passo(
            'owner@example.test', 'purchase', 'main', 0, 1, 'amigos_configuracoes', null);
          if result->>'status' = 'processed' then raise exception 'Automático duplicou o processamento'; end if;
        end if;
        select u.user_data->'state' into data from public.amigos_usuarios u where u.email = 'owner@example.test';
        if (data->>'balance')::numeric <> 5 * quantity or jsonb_array_length(data->'cycleReentries') <> 1
          or (data->'cycleReentries'->0->>'quantity')::integer <> quantity
          or data->'positionPurchases'->0->'cycleDepartures' <> '[0]'::jsonb then
          raise exception 'Saldo, saída ou recompra consolidados inválidos';
        end if;
        raise sqlstate 'ZX001' using message = 'reverter cenário de teste';
      exception when sqlstate 'ZX001' then
        null;
      end;
    end loop;
  end loop;
end;
$test$;
do $test$
declare
  bonus_id uuid := pg_catalog.gen_random_uuid();
  payment jsonb := jsonb_build_object('id', pg_catalog.gen_random_uuid(), 'amount_cents', 1500,
    'description', 'Teste', 'occurred_at', now(), 'created_at', now());
  result jsonb;
  child jsonb;
begin
  insert into public.amigos_usuarios (email, name, user_data) values
    ('referrer@example.test', 'Indicador', '{"email":"referrer@example.test","state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"referrer-purchase","unitValue":5,"quantity":1,"status":"aprovado","approvedAt":1}],"cycleReentries":[]}}'),
    ('child@example.test', 'Indicado', '{"email":"child@example.test","accountGeneration":"child-generation","referredBy":"referrer@example.test","state":{"balance":0,"needsNextCycle":false,"positionPurchases":[{"id":"child-purchase","unitValue":5,"quantity":3,"status":"pendente"}],"cycleReentries":[]}}');
  update public.amigos_configuracoes set setting_value = '{"enabled":true}'::jsonb where setting_name = 'referral_bonus';
  result := public.amigos_aprovar_compra_com_indicacao(
    'child@example.test', 'child-purchase', 'pendente', '0'::jsonb, '0'::jsonb, 2, payment, bonus_id);
  select u.user_data into child from public.amigos_usuarios u where u.email = 'child@example.test';
  if result->'referralHandled' is distinct from 'true'::jsonb
    or result->'bonus'->>'id' is distinct from bonus_id::text
    or child->'state'->'positionPurchases'->0->'consolidatedQueue' is distinct from 'true'::jsonb
    or child->'state'->'balance' <> '0'::jsonb then
    raise exception 'A aprovação com indicação não preservou a fila consolidada';
  end if;
end;
$test$;
rollback;
