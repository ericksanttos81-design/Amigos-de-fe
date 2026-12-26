-- Execute no Supabase, após os scripts de caixa, fila consolidada e etapa 3.
-- A transação preserva os bloqueios existentes e mantém as verificações de saldo.
begin;

do $migration$
declare
  signature text;
  definition text;
  original_guard constant text := $old$  if current_data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
     or current_data->'state'->'needsNextCycle' = 'true'::jsonb then
    return jsonb_build_object('status', 'attention', 'message', 'O usuário da primeira posição possui outro bloqueio.');
  end if;$old$;
  automatic_guard constant text := '  -- O automático preserva o bloqueio existente.';
  manual_guard constant text := $new$  -- O automático preserva o bloqueio existente; a aprovação manual mantém a verificação.
  if p_manual and (current_data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
     or current_data->'state'->'needsNextCycle' = 'true'::jsonb) then
    return jsonb_build_object('status', 'attention', 'message', 'O usuário da primeira posição possui outro bloqueio.');
  end if;$new$;
  original_block constant text := $old$    block := jsonb_build_object('active', true, 'id', pg_catalog.gen_random_uuid()::text,
      'sourceType', 'reentry', 'sourceId', p_id, 'positionIndex', 0, 'approvedAt', p_time,
      'unitValue', unit_value, 'quantity', quantity, 'amount', unit_value * quantity);
    perform public.amigos_atualizar_bloqueio_ciclo(p_email, block);$old$;
  preserved_block constant text := $new$    if current_data->'state'->'manualCycleBlock'->'active' is distinct from 'true'::jsonb
       and current_data->'state'->'needsNextCycle' is distinct from 'true'::jsonb then
      block := jsonb_build_object('active', true, 'id', pg_catalog.gen_random_uuid()::text,
        'sourceType', 'reentry', 'sourceId', p_id, 'positionIndex', 0, 'approvedAt', p_time,
        'unitValue', unit_value, 'quantity', quantity, 'amount', unit_value * quantity);
      perform public.amigos_atualizar_bloqueio_ciclo(p_email, block);
    end if;$new$;
  old_ten constant text := '  if p_type = ''reentry'' and not p_manual then';
  new_ten constant text := $new$  if p_type = 'reentry' and not p_manual
     and current_data->'state'->'manualCycleBlock'->'active' is distinct from 'true'::jsonb
     and current_data->'state'->'needsNextCycle' is distinct from 'true'::jsonb then$new$;
begin
  foreach signature in array array[
    'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)',
    'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)',
    'public.amigos_caixa_dez_passo_v2(text,text,text,integer,bigint,text,jsonb,boolean)'
  ] loop
    if pg_catalog.to_regprocedure(signature) is null then raise exception 'Função automática ausente: %', signature; end if;
    definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
    if strpos(definition, automatic_guard) = 0 and strpos(definition, manual_guard) = 0 then
      if length(definition) - length(replace(definition, original_guard, '')) <> length(original_guard) then
        raise exception 'Verificação de bloqueio incompatível: %', signature;
      end if;
      definition := replace(definition, original_guard,
        case when signature like '%dez_passo_v2%' then manual_guard else automatic_guard end);
    end if;
    if signature like '%dez_passo_v2%' then
      if strpos(definition, new_ten) = 0 then
        if length(definition) - length(replace(definition, old_ten, '')) <> length(old_ten) then
          raise exception 'Bloqueio da etapa 3 incompatível: %', signature;
        end if;
        definition := replace(definition, old_ten, new_ten);
      end if;
    elsif strpos(definition, preserved_block) = 0 then
      if length(definition) - length(replace(definition, original_block, '')) <> length(original_block) then
        raise exception 'Bloqueio da etapa 3 incompatível: %', signature;
      end if;
      definition := replace(definition, original_block, preserved_block);
    end if;
    execute definition;
  end loop;
end;
$migration$;

do $migration$
declare
  signature constant text := 'public.amigos_etapa3_consolidada_automatica(text,text,bigint,text,text,jsonb)';
  definition text;
  original_guard constant text := $old$  if data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
     or data->'state'->'needsNextCycle' = 'true'::jsonb then
    return jsonb_build_object('status', 'attention', 'message', 'O usuário possui outro bloqueio');
  end if;$old$;
  automatic_guard constant text := '  -- O automático preserva o bloqueio existente.';
  original_block constant text := $old$  perform public.amigos_atualizar_bloqueio_ciclo(p_email, jsonb_build_object(
    'active', true, 'id', p_block_id, 'sourceType', 'reentry', 'sourceId', p_entry_id,
    'positionIndex', 0, 'approvedAt', p_approved_at, 'unitValue', 5,
    'quantity', quantity, 'amount', 5 * quantity));$old$;
  preserved_block constant text := $new$  if data->'state'->'manualCycleBlock'->'active' is distinct from 'true'::jsonb
     and data->'state'->'needsNextCycle' is distinct from 'true'::jsonb then
    perform public.amigos_atualizar_bloqueio_ciclo(p_email, jsonb_build_object(
      'active', true, 'id', p_block_id, 'sourceType', 'reentry', 'sourceId', p_entry_id,
      'positionIndex', 0, 'approvedAt', p_approved_at, 'unitValue', 5,
      'quantity', quantity, 'amount', 5 * quantity));
  end if;$new$;
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Função automática ausente: %', signature; end if;
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  if strpos(definition, automatic_guard) = 0 then
    if length(definition) - length(replace(definition, original_guard, '')) <> length(original_guard) then
      raise exception 'Verificação de bloqueio incompatível: %', signature;
    end if;
    definition := replace(definition, original_guard, automatic_guard);
  end if;
  if strpos(definition, preserved_block) = 0 then
    if length(definition) - length(replace(definition, original_block, '')) <> length(original_block) then
      raise exception 'Bloqueio da etapa 3 incompatível: %', signature;
    end if;
    definition := replace(definition, original_block, preserved_block);
  end if;
  execute definition;
end;
$migration$;

commit;
