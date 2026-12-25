begin;

do $migration$
declare
  signature constant text := 'public.amigos_aprovar_fila_inicial_manual(text,text,integer,bigint)';
  definition text;
  old_guard constant text := '     or purchase->>''queueOrigin'' is distinct from ''initial''
     or purchase->>''source'' = ''referral_bonus'' or purchase ? ''cycleUnlockBlockId''';
  new_guard constant text := '     or (purchase->>''queueOrigin'' is distinct from ''initial''
       and purchase->''cycleRestartQueue'' is distinct from ''true''::jsonb)
     or purchase->>''source'' = ''referral_bonus''
     or (purchase ? ''cycleUnlockBlockId'' and purchase->''cycleRestartQueue'' is distinct from ''true''::jsonb)
     or (purchase->''cycleRestartQueue'' = ''true''::jsonb and (
       purchase->>''cycleUnlockBlockId'' is null
       or (purchase->>''quantity'')::integer is distinct from 1
       or (purchase->>''cycleRestartQuantity'')::integer is null
       or (purchase->>''cycleRestartQuantity'')::integer not between 1 and 3
       or (purchase->>''paymentQuantity'')::integer is distinct from (purchase->>''cycleRestartQuantity'')::integer
       or purchase->''consolidatedQueue'' is distinct from ''true''::jsonb))';
  old_quantity constant text := '  quantity := (purchase->>''quantity'')::integer;';
  new_quantity constant text := '  quantity := coalesce((purchase->>''cycleRestartQuantity'')::integer, (purchase->>''quantity'')::integer);';
  old_candidates constant text := '      and p.item->>''queueOrigin'' = ''initial'' and p.item->>''source'' is distinct from ''referral_bonus''
      and not (p.item ? ''cycleUnlockBlockId'')';
  new_candidates constant text := '      and (p.item->>''queueOrigin'' = ''initial'' or p.item->''cycleRestartQueue'' = ''true''::jsonb)
      and p.item->>''source'' is distinct from ''referral_bonus''
      and (not (p.item ? ''cycleUnlockBlockId'') or p.item->''cycleRestartQueue'' = ''true''::jsonb)';
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Aprovação da fila inicial manual não encontrada'; end if;
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  if strpos(definition, 'cycleRestartQuantity') = 0 then
    if length(definition) - length(replace(definition, old_guard, '')) <> length(old_guard)
      or length(definition) - length(replace(definition, old_quantity, '')) <> length(old_quantity)
      or length(definition) - length(replace(definition, old_candidates, '')) <> length(old_candidates) then
      raise exception 'Versão incompatível da aprovação manual da fila inicial';
    end if;
    definition := replace(definition, old_guard, new_guard);
    definition := replace(definition, old_quantity, new_quantity);
    definition := replace(definition, old_candidates, new_candidates);
    execute definition;
  end if;
end;
$migration$;

do $migration$
declare
  signature constant text := 'public.amigos_aprovar_retro_manual(text,text,bigint)';
  definition text;
  old_quantity_guard constant text := '     or (source->>''quantity'')::integer is distinct from quantity';
  new_quantity_guard constant text := '     or coalesce((source->>''cycleRestartQuantity'')::integer, (source->>''quantity'')::integer) is distinct from quantity';
  old_legacy_guard constant text := '  if entry is null or entry->''manualRetro'' is distinct from ''true''::jsonb
     or entry->>''unitValue'' is distinct from ''5'' or entry->>''sourceType'' is distinct from ''purchase''';
  new_legacy_guard constant text := '  if entry is null or entry->>''unitValue'' is distinct from ''5''
     or entry->>''sourceType'' is distinct from ''purchase''';
  old_quantity_assignment constant text := '  quantity := (entry->>''quantity'')::integer;';
  new_quantity_assignment constant text := '  quantity := coalesce((entry->>''quantity'')::integer,
    (source->>''cycleRestartQuantity'')::integer, (source->>''quantity'')::integer, 1);';
  old_entry_update constant text := '  data := jsonb_set(data, array[''state'',''cycleReentries'',entry_index::text,''stage3Approved''], ''true''::jsonb, true);';
  new_entry_update constant text := '  data := jsonb_set(data, array[''state'',''cycleReentries'',entry_index::text,''quantity''], to_jsonb(quantity), true);
  data := jsonb_set(data, array[''state'',''cycleReentries'',entry_index::text,''manualRetro''], ''true''::jsonb, true);
  data := jsonb_set(data, array[''state'',''cycleReentries'',entry_index::text,''stage3Approved''], ''true''::jsonb, true);';
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Aprovação da retroalimentação manual não encontrada'; end if;
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  if strpos(definition, 'cycleRestartQuantity') = 0 then
    if length(definition) - length(replace(definition, old_quantity_guard, '')) <> length(old_quantity_guard) then
      raise exception 'Versão incompatível da aprovação manual da retroalimentação';
    end if;
    execute replace(definition, old_quantity_guard, new_quantity_guard);
    definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  end if;
  if strpos(definition, 'entry->''manualRetro'' is distinct from') > 0 then
    if length(definition) - length(replace(definition, old_legacy_guard, '')) = length(old_legacy_guard)
      and length(definition) - length(replace(definition, old_quantity_assignment, '')) = length(old_quantity_assignment)
      and length(definition) - length(replace(definition, old_entry_update, '')) = length(old_entry_update) then
      definition := replace(definition, old_legacy_guard, new_legacy_guard);
      definition := replace(definition, old_quantity_assignment, new_quantity_assignment);
      definition := replace(definition, old_entry_update, new_entry_update);
      execute definition;
    end if;
  end if;
end;
$migration$;

do $migration$
declare
  signature constant text := 'public.amigos_retro_manual_proteger_estado()';
  definition text;
  old_quantity_guard constant text := '        or new_item->''quantity'' is distinct from old_item->''quantity'' then';
  new_quantity_guard constant text := '        or coalesce(new_item->''cycleRestartQuantity'', new_item->''quantity'') is distinct from old_item->''quantity'' then';
begin
  if pg_catalog.to_regprocedure(signature) is null then raise exception 'Proteção da retroalimentação manual não encontrada'; end if;
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
  if strpos(definition, 'cycleRestartQuantity') = 0 then
    if length(definition) - length(replace(definition, old_quantity_guard, '')) <> length(old_quantity_guard) then
      raise exception 'Versão incompatível da proteção da retroalimentação manual';
    end if;
    execute replace(definition, old_quantity_guard, new_quantity_guard);
  end if;
end;
$migration$;

create or replace function public.amigos_regra_fila_reiniciada()
returns boolean language sql stable security invoker set search_path = ''
as $$
  select public.amigos_regra_retro_manual()
    and strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_aprovar_fila_inicial_manual(text,text,integer,bigint)'::regprocedure),
      'cycleRestartQuantity') > 0
    and strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_aprovar_retro_manual(text,text,bigint)'::regprocedure),
      'cycleRestartQuantity') > 0
    and strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_aprovar_retro_manual(text,text,bigint)'::regprocedure),
      'entry->''manualRetro'' is distinct from') = 0
    and strpos(pg_catalog.pg_get_functiondef(
      'public.amigos_retro_manual_proteger_estado()'::regprocedure),
      'cycleRestartQuantity') > 0
$$;

revoke all on function public.amigos_regra_fila_reiniciada() from public, anon, authenticated;
grant execute on function public.amigos_regra_fila_reiniciada() to service_role;
notify pgrst, 'reload schema';
commit;
