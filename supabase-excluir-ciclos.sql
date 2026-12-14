-- Execute no Supabase SQL Editor antes de atualizar o servidor.
create or replace function public.amigos_preservar_exclusoes_ciclo()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous_deletions jsonb := coalesce(old.user_data->'state'->'cycleDeletions', '[]'::jsonb);
  next_deletions jsonb := coalesce(new.user_data->'state'->'cycleDeletions', '[]'::jsonb);
  previous_entries jsonb := coalesce(old.user_data->'state'->'cycleReentries', '[]'::jsonb);
  next_entries jsonb := coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb);
  deletion jsonb;
  old_source jsonb;
  new_source jsonb;
  next_block jsonb := new.user_data->'state'->'manualCycleBlock';
begin
  if pg_catalog.current_setting('amigos.test_reset', true) = '1' then
    return new;
  end if;
  if jsonb_typeof(previous_deletions) is distinct from 'array'
    or jsonb_typeof(next_deletions) is distinct from 'array'
    or jsonb_typeof(previous_entries) is distinct from 'array'
    or jsonb_typeof(next_entries) is distinct from 'array' then
    raise exception 'Histórico de ciclos inválido';
  end if;
  if previous_deletions is distinct from next_deletions
    and pg_catalog.current_setting('amigos.cycle_delete_write', true) is distinct from '1' then
    raise exception 'Não é permitido sobrescrever exclusões de ciclos';
  end if;
  if next_block->'active' = 'true'::jsonb
    and next_block is distinct from old.user_data->'state'->'manualCycleBlock'
    and exists (
      select 1 from jsonb_array_elements(previous_deletions) as item
      where item->>'sourceType' = next_block->>'sourceType'
        and item->>'sourceId' = next_block->>'sourceId'
        and (item->>'positionIndex')::integer = (next_block->>'positionIndex')::integer
        and (item->>'approvedAt')::bigint = (next_block->>'approvedAt')::bigint
    ) then
    raise exception 'Não é permitido bloquear posição excluída';
  end if;
  for deletion in select item from jsonb_array_elements(previous_deletions) as item loop
    if deletion->>'sourceType' = 'purchase' then
      select item into old_source from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) as item
        where item->>'id' = deletion->>'sourceId' and coalesce((item->>'approvedAt')::bigint, 0) = (deletion->>'approvedAt')::bigint;
      select item into new_source from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) as item
        where item->>'id' = deletion->>'sourceId' and coalesce((item->>'approvedAt')::bigint, 0) = (deletion->>'approvedAt')::bigint;
      if old_source is not null and new_source is not null and
        (coalesce(old_source->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array((deletion->>'positionIndex')::integer))
        is distinct from
        (coalesce(new_source->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array((deletion->>'positionIndex')::integer)) then
        raise exception 'Não é permitido aprovar posição excluída';
      end if;
    elsif deletion->>'sourceType' = 'reentry' then
      select item into old_source from jsonb_array_elements(previous_entries) as item
        where item->>'id' = deletion->>'sourceId' and (item->>'approvedAt')::bigint = (deletion->>'approvedAt')::bigint;
      select item into new_source from jsonb_array_elements(next_entries) as item
        where item->>'id' = deletion->>'sourceId' and (item->>'approvedAt')::bigint = (deletion->>'approvedAt')::bigint;
      if old_source is not null and new_source is not null and
        (old_source->'cycleApproved' is distinct from new_source->'cycleApproved'
          or old_source->'stage3Approved' is distinct from new_source->'stage3Approved') then
        raise exception 'Não é permitido aprovar posição excluída';
      end if;
    else
      raise exception 'Exclusão de ciclo inválida';
    end if;
    if old_source is not null and exists (
      select 1 from jsonb_array_elements(next_entries) as entry
      where entry->>'sourceType' = deletion->>'sourceType'
        and entry->>'sourceId' = deletion->>'sourceId'
        and (entry->>'sourcePositionIndex')::integer = (deletion->>'positionIndex')::integer
        and not exists (select 1 from jsonb_array_elements(previous_entries) as previous where previous->>'id' = entry->>'id')
    ) then
      raise exception 'Não é permitido criar recompra de posição excluída';
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists amigos_preservar_exclusoes_ciclo on public.amigos_usuarios;
create trigger amigos_preservar_exclusoes_ciclo
  before update on public.amigos_usuarios
  for each row execute function public.amigos_preservar_exclusoes_ciclo();

create or replace function public.amigos_excluir_posicao_ciclo(
  p_email text, p_source_type text, p_source_id text, p_position_index integer, p_approved_at bigint
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  deletions jsonb;
  entries jsonb;
  source jsonb;
  linked jsonb;
  deletion jsonb;
  quantity bigint;
  slots bigint;
  remaining numeric;
begin
  if p_source_type not in ('purchase', 'reentry') or p_source_type is null
    or p_source_id is null or p_source_id = '' or p_position_index is null or p_position_index < 0
    or p_approved_at is null or p_approved_at < 0
    or (p_source_type = 'reentry' and p_position_index <> 0) then
    raise exception 'Identificação da posição inválida';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null or jsonb_typeof(current_data->'state') is distinct from 'object' then
    raise exception 'Usuário ou estado não encontrado';
  end if;
  deletions := coalesce(current_data->'state'->'cycleDeletions', '[]'::jsonb);
  entries := coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(deletions) is distinct from 'array' or jsonb_typeof(entries) is distinct from 'array' then
    raise exception 'Histórico de ciclos inválido';
  end if;
  deletion := jsonb_build_object('sourceType', p_source_type, 'sourceId', p_source_id,
    'positionIndex', p_position_index, 'approvedAt', p_approved_at);
  if deletions @> jsonb_build_array(deletion) then
    return jsonb_build_object('deletions', deletions, 'duplicate', true);
  end if;
  if p_source_type = 'purchase' then
    select item into source from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) as item
      where item->>'id' = p_source_id and item->>'status' = 'aprovado';
    quantity := (source->>'quantity')::bigint;
    slots := quantity;
  else
    select item into source from jsonb_array_elements(entries) as item where item->>'id' = p_source_id;
    quantity := coalesce((source->>'quantity')::bigint, 1);
    slots := 1;
  end if;
  if source is null or source->>'unitValue' is null or (source->>'unitValue')::integer not in (5, 10)
    or quantity is null or quantity < 1 or p_position_index >= slots
    or coalesce((source->>'approvedAt')::bigint, 0) is distinct from p_approved_at then
    raise exception 'Posição da fila alterada ou inválida';
  end if;
  select item into linked from jsonb_array_elements(entries) as item
    where item->>'sourceType' = p_source_type and item->>'sourceId' = p_source_id
      and (item->>'sourcePositionIndex')::integer = p_position_index;
  if (p_source_type = 'reentry' and source->'stage3Approved' is distinct from 'true'::jsonb)
    or (linked is not null and linked->'stage3Approved' is distinct from 'true'::jsonb) then
    raise exception 'Aprove a Etapa 3 vinculada antes de excluir esta posição';
  end if;
  if current_data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb then
    select coalesce(sum((purchase->>'quantity')::bigint - (
      select count(*) from jsonb_array_elements(deletions) as deleted
      where deleted->>'sourceType' = 'purchase' and deleted->>'sourceId' = purchase->>'id'
        and (deleted->>'approvedAt')::bigint = coalesce((purchase->>'approvedAt')::bigint, 0)
        and (deleted->>'positionIndex')::bigint >= 0
        and (deleted->>'positionIndex')::bigint < (purchase->>'quantity')::bigint
    )), 0) into remaining
    from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) as purchase
    where purchase->>'status' = 'aprovado' and (purchase->>'unitValue')::integer in (5, 10)
      and (purchase->>'quantity')::bigint > 0;
    select remaining + count(*) into remaining from jsonb_array_elements(entries) as entry
    where not exists (
      select 1 from jsonb_array_elements(deletions) as deleted
      where deleted->>'sourceType' = 'reentry' and deleted->>'sourceId' = entry->>'id'
        and (deleted->>'positionIndex')::integer = 0
        and (deleted->>'approvedAt')::bigint = (entry->>'approvedAt')::bigint
    );
    if remaining <= 1 then
      raise exception 'Desbloqueie o usuário antes de excluir a última posição';
    end if;
  end if;
  deletions := deletions || jsonb_build_array(deletion);
  current_data := jsonb_set(current_data, '{state,cycleDeletions}', deletions, true);
  perform pg_catalog.set_config('amigos.cycle_delete_write', '1', true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('deletions', deletions, 'duplicate', false);
end;
$$;

revoke all on function public.amigos_excluir_posicao_ciclo(text, text, text, integer, bigint)
  from public, anon, authenticated;
grant execute on function public.amigos_excluir_posicao_ciclo(text, text, text, integer, bigint)
  to service_role;
