-- Execute no Supabase SQL Editor antes de atualizar o servidor.
create or replace function public.amigos_preservar_bloqueio_ciclo()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.user_data->'state'->'manualCycleBlock' is distinct from old.user_data->'state'->'manualCycleBlock'
    and pg_catalog.current_setting('amigos.cycle_block_write', true) is distinct from '1' then
    raise exception 'Não é permitido sobrescrever o bloqueio administrativo';
  end if;
  return new;
end;
$$;

drop trigger if exists amigos_preservar_bloqueio_ciclo on public.amigos_usuarios;
create trigger amigos_preservar_bloqueio_ciclo
  before update on public.amigos_usuarios
  for each row execute function public.amigos_preservar_bloqueio_ciclo();

create or replace function public.amigos_atualizar_bloqueio_ciclo(p_email text, p_block jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  existing jsonb;
  source jsonb;
  new_block jsonb;
  source_type text;
  source_id text;
  source_index integer;
  source_time bigint;
  unit_value integer;
  quantity integer;
  slots integer;
begin
  if jsonb_typeof(p_block) is distinct from 'object'
    or jsonb_typeof(p_block->'active') is distinct from 'boolean'
    or jsonb_typeof(p_block->'id') is distinct from 'string'
    or p_block->>'id' = '' then
    raise exception 'Bloqueio inválido';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null or jsonb_typeof(current_data->'state') is distinct from 'object' then
    raise exception 'Usuário ou estado não encontrado';
  end if;
  existing := current_data->'state'->'manualCycleBlock';
  if existing is not null and jsonb_typeof(existing->'active') is distinct from 'boolean' then
    raise exception 'Bloqueio existente inválido';
  end if;

  if p_block->'active' = 'true'::jsonb then
    source_type := p_block->>'sourceType';
    source_id := p_block->>'sourceId';
    source_index := (p_block->>'positionIndex')::integer;
    source_time := (p_block->>'approvedAt')::bigint;
    if source_type = 'purchase' then
      select item into source from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) as item
        where item->>'id' = source_id and item->>'status' = 'aprovado';
      quantity := (source->>'quantity')::integer;
      slots := quantity;
    elsif source_type = 'reentry' then
      select item into source from jsonb_array_elements(coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb)) as item
        where item->>'id' = source_id;
      quantity := coalesce((source->>'quantity')::integer, 1);
      slots := 1;
    else
      raise exception 'Tipo da posição inválido';
    end if;
    unit_value := (source->>'unitValue')::integer;
    if source is null or unit_value not in (5, 10) or unit_value is null or quantity is null or quantity < 1
      or source_index is null or source_index < 0 or source_index >= slots
      or source_time is null or source_time <> coalesce((source->>'approvedAt')::bigint, 0)
      or (p_block->>'unitValue')::integer is distinct from unit_value
      or (p_block->>'quantity')::integer is distinct from quantity
      or (p_block->>'amount')::bigint is distinct from unit_value::bigint * quantity
      or unit_value::bigint * quantity > 9999999 then
      raise exception 'Posição da fila alterada ou inválida';
    end if;
    if existing->'active' = 'true'::jsonb then
      if existing->>'sourceType' = source_type and existing->>'sourceId' = source_id
        and (existing->>'positionIndex')::integer = source_index
        and (existing->>'approvedAt')::bigint = source_time
        and (existing->>'unitValue')::integer = unit_value
        and (existing->>'quantity')::integer = quantity then
        return jsonb_build_object('block', existing, 'duplicate', true);
      end if;
      raise exception 'Usuário já bloqueado por outra posição';
    end if;
    new_block := jsonb_build_object('active', true, 'id', p_block->>'id',
      'sourceType', source_type, 'sourceId', source_id, 'positionIndex', source_index,
      'approvedAt', source_time, 'unitValue', unit_value, 'quantity', quantity,
      'amount', unit_value::bigint * quantity);
  else
    if existing is null or existing->>'id' is distinct from p_block->>'id' then
      raise exception 'Bloqueio foi alterado';
    end if;
    if existing->'active' = 'false'::jsonb then
      return jsonb_build_object('block', existing, 'duplicate', true);
    end if;
    new_block := jsonb_set(existing, '{active}', 'false'::jsonb);
  end if;

  current_data := jsonb_set(current_data, '{state,manualCycleBlock}', new_block, true);
  perform pg_catalog.set_config('amigos.cycle_block_write', '1', true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('block', new_block, 'duplicate', false);
end;
$$;

revoke all on function public.amigos_atualizar_bloqueio_ciclo(text, jsonb) from public, anon, authenticated;
grant execute on function public.amigos_atualizar_bloqueio_ciclo(text, jsonb) to service_role;
