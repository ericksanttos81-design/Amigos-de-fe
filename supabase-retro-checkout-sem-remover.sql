-- Executar somente após backup e validação no ambiente de teste, com os servidores parados.
-- Requer as migrações da fila inicial, da retroalimentação manual e da etapa 3.
-- Nenhuma permissão de função já existente é removida.
start transaction;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $migration$
declare
  signature constant text := 'public.amigos_aprovar_compra_desbloquear(text,text,text,jsonb,jsonb,bigint,jsonb)';
  definition text;
  original constant text := $old$     and (block->>'quantity')::integer = (purchase->>'quantity')::integer
     and (block->>'amount')::bigint = (purchase->>'unitValue')::bigint * (purchase->>'quantity')::bigint then$old$;
  replacement constant text := $new$     and (block->>'quantity')::integer = coalesce((purchase->>'paymentQuantity')::integer, (purchase->>'quantity')::integer)
     and (block->>'amount')::bigint = (purchase->>'unitValue')::bigint * coalesce((purchase->>'paymentQuantity')::integer, (purchase->>'quantity')::integer)
     and (case when block->>'id' like 'stage3:%' then purchase->>'cycleUnlockBlockId' = block->>'id'
       else purchase->>'cycleUnlockBlockId' is null end) then$new$;
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Função de desbloqueio ausente'; end if;
  definition := replace(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature)), E'\r\n', E'\n');
  if strpos(definition, replace(replacement, E'\r\n', E'\n')) = 0 then
    if length(definition) - length(replace(definition, replace(original, E'\r\n', E'\n'), ''))
      <> length(replace(original, E'\r\n', E'\n')) then
      raise exception 'Versão incompatível do desbloqueio; nenhuma alteração foi aplicada';
    end if;
    execute replace(definition, replace(original, E'\r\n', E'\n'), replace(replacement, E'\r\n', E'\n'));
  end if;
  if pg_catalog.to_regprocedure('public.amigos_regra_etapa3_checkout()') is null then
    raise exception 'Migração do checkout da etapa 3 ausente';
  end if;
  if public.amigos_regra_etapa3_checkout() is distinct from true then
    raise exception 'Checkout da etapa 3 incompleto; nenhuma alteração foi aplicada';
  end if;
end;
$migration$;

do $migration$
declare
  definition text;
  original_start constant text := '  separated boolean;';
  replacement_start constant text := $new$  separated boolean;
  first_time bigint;
  tied bigint;
  invalid_time boolean;
  -- retro checkout manual v1$new$;
  original_duplicate constant text := $old$  if entry->'stage3Approved' = 'true'::jsonb then$old$;
  replacement_duplicate constant text := $new$  if entry->'stage3Approved' is distinct from 'true'::jsonb then
  if data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
    or data->'state'->'needsNextCycle' = 'true'::jsonb then
    raise exception 'O usuário já possui um bloqueio pendente';
  end if;
  select min((r.item->>'approvedAt')::bigint),
    count(*) filter (where (r.item->>'approvedAt')::bigint = p_approved_at),
    coalesce(bool_or(r.item->>'approvedAt' is null), false)
  into first_time, tied, invalid_time
  from public.amigos_usuarios u
  cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r(item)
  where r.item->'manualRetro' = 'true'::jsonb
    and r.item->'stage3Approved' is distinct from 'true'::jsonb
    and not exists (
      select 1 from jsonb_array_elements(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d(item)
      where d.item->>'sourceType' = 'reentry' and d.item->>'sourceId' = r.item->>'id'
        and (d.item->>'positionIndex')::integer = 0
        and (d.item->>'approvedAt')::bigint = (r.item->>'approvedAt')::bigint
    );
  if invalid_time or tied <> 1 then raise exception 'Ordem da retroalimentação exige revisão'; end if;
  if first_time is distinct from p_approved_at then
    raise exception 'Somente a primeira posição da retroalimentação pode ser aprovada';
  end if;
  end if;
  if entry->'stage3Approved' = 'true'::jsonb then$new$;
  original_return constant text := $old$  return jsonb_build_object('duplicate', false, 'state', data->'state');$old$;
  replacement_return constant text := $new$
  perform public.amigos_atualizar_bloqueio_ciclo(p_email, jsonb_build_object(
    'active', true, 'id', 'stage3:' || pg_catalog.gen_random_uuid()::text,
    'sourceType', 'reentry', 'sourceId', p_entry_id, 'positionIndex', 0,
    'approvedAt', p_approved_at, 'unitValue', 5, 'quantity', quantity, 'amount', 5 * quantity));
  select user_data into data from public.amigos_usuarios where email = p_email;
  return jsonb_build_object('duplicate', false, 'state', data->'state');$new$;
begin
  if pg_catalog.to_regprocedure('public.amigos_regra_retro_manual()') is null
    or pg_catalog.to_regprocedure('public.amigos_regra_etapa3_checkout()') is null
    or pg_catalog.to_regprocedure('public.amigos_aprovar_retro_manual(text,text,bigint)') is null then
    raise exception 'As migrações da retroalimentação e do checkout são necessárias';
  end if;
  if public.amigos_regra_retro_manual() is distinct from true
    or public.amigos_regra_etapa3_checkout() is distinct from true then
    raise exception 'As migrações da retroalimentação ou do checkout estão incompletas';
  end if;
  if pg_catalog.has_function_privilege('anon', 'public.amigos_aprovar_retro_manual(text,text,bigint)', 'execute')
    or pg_catalog.has_function_privilege('authenticated', 'public.amigos_aprovar_retro_manual(text,text,bigint)', 'execute') then
    raise exception 'A aprovação manual possui permissões que exigem revisão';
  end if;
  definition := replace(pg_catalog.pg_get_functiondef('public.amigos_aprovar_retro_manual(text,text,bigint)'::regprocedure), E'\r\n', E'\n');
  if strpos(definition, '-- retro checkout manual v1') = 0 then
    if length(definition) - length(replace(definition, original_start, '')) <> length(original_start)
      or length(definition) - length(replace(definition, replace(original_duplicate, E'\r\n', E'\n'), ''))
        <> length(replace(original_duplicate, E'\r\n', E'\n'))
      or length(definition) - length(replace(definition, replace(original_return, E'\r\n', E'\n'), ''))
        <> length(replace(original_return, E'\r\n', E'\n')) then
      raise exception 'Versão incompatível da aprovação manual de retroalimentação';
    end if;
    definition := replace(definition, original_start, replace(replacement_start, E'\r\n', E'\n'));
    definition := replace(definition, replace(original_duplicate, E'\r\n', E'\n'), replace(replacement_duplicate, E'\r\n', E'\n'));
    definition := replace(definition, replace(original_return, E'\r\n', E'\n'), replace(replacement_return, E'\r\n', E'\n'));
    execute definition;
  elsif strpos(definition, replace(replacement_start, E'\r\n', E'\n')) = 0
    or strpos(definition, replace(replacement_duplicate, E'\r\n', E'\n')) = 0
    or strpos(definition, replace(replacement_return, E'\r\n', E'\n')) = 0 then
    raise exception 'A aprovação manual de retroalimentação foi alterada e exige revisão';
  end if;
end;
$migration$;

do $migration$
declare
  existed boolean := pg_catalog.to_regprocedure('public.amigos_regra_retro_checkout_manual()') is not null;
  definition text;
begin
  if existed and (pg_catalog.has_function_privilege('anon', 'public.amigos_regra_retro_checkout_manual()', 'execute')
    or pg_catalog.has_function_privilege('authenticated', 'public.amigos_regra_retro_checkout_manual()', 'execute')) then
    raise exception 'A regra de checkout possui permissões que exigem revisão';
  end if;
  if existed then
    definition := pg_catalog.pg_get_functiondef('public.amigos_regra_retro_checkout_manual()'::regprocedure);
    if strpos(definition, 'public.amigos_regra_retro_manual()') = 0
      or strpos(definition, 'public.amigos_regra_etapa3_checkout()') = 0
      or strpos(definition, '-- retro checkout manual v1') = 0
      or strpos(definition, 'Somente a primeira posição da retroalimentação') = 0
      or strpos(definition, 'O usuário já possui um bloqueio pendente') = 0
      or strpos(definition, 'perform public.amigos_atualizar_bloqueio_ciclo(') = 0 then
      raise exception 'Versão incompatível da regra de checkout; nenhuma alteração foi aplicada';
    end if;
  end if;
  execute $definition$
    create or replace function public.amigos_regra_retro_checkout_manual()
    returns boolean language sql stable security invoker set search_path = ''
    as $function$
      select coalesce(public.amigos_regra_retro_manual()
        and public.amigos_regra_etapa3_checkout()
        and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
          'public.amigos_aprovar_retro_manual(text,text,bigint)')), '-- retro checkout manual v1') > 0
        and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
          'public.amigos_aprovar_retro_manual(text,text,bigint)')), 'Somente a primeira posição da retroalimentação') > 0
        and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
          'public.amigos_aprovar_retro_manual(text,text,bigint)')), 'O usuário já possui um bloqueio pendente') > 0
        and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
          'public.amigos_aprovar_retro_manual(text,text,bigint)')), 'perform public.amigos_atualizar_bloqueio_ciclo(') > 0,
        false)
    $function$
  $definition$;
  if not existed then
    execute 'revoke all on function public.amigos_regra_retro_checkout_manual() from public, anon, authenticated';
  end if;
end;
$migration$;

grant execute on function public.amigos_aprovar_retro_manual(text, text, bigint) to service_role;
grant execute on function public.amigos_regra_retro_checkout_manual() to service_role;
notify pgrst, 'reload schema';
commit;
