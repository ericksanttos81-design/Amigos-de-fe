-- Execute no Supabase SQL Editor antes de atualizar o servidor.
-- Apenas retira a compra processada da tabela do ADM (deletedPurchaseHistoryIds);
-- a compra, o saldo e as filas permanecem intactos.
begin;

create or replace function public.amigos_excluir_historico_compra(p_email text, p_generation text, p_id text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  deleted_ids jsonb;
  matches bigint;
begin
  if p_id is null or btrim(p_id) = '' or length(p_id) > 128 then
    raise exception 'Identificador da compra inválido';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null
    or coalesce(current_data->>'accountGeneration', '') <> coalesce(p_generation, '') then
    return jsonb_build_object('error', 'PURCHASE_HISTORY_CHANGED');
  end if;
  deleted_ids := coalesce(nullif(current_data->'deletedPurchaseHistoryIds', 'null'::jsonb), '[]'::jsonb);
  if jsonb_typeof(deleted_ids) <> 'array'
    or jsonb_typeof(current_data->'state'->'positionPurchases') is distinct from 'array' then
    raise exception 'Histórico administrativo inválido';
  end if;
  select count(*) into matches
    from jsonb_array_elements(current_data->'state'->'positionPurchases') item
    where item->>'id' = p_id and item->>'status' in ('aprovado', 'rejeitado');
  if matches <> 1 or deleted_ids @> jsonb_build_array(p_id) then
    return jsonb_build_object('error', 'PURCHASE_HISTORY_CHANGED');
  end if;

  deleted_ids := deleted_ids || jsonb_build_array(p_id);
  update public.amigos_usuarios
    set user_data = jsonb_set(current_data, '{deletedPurchaseHistoryIds}', deleted_ids, true)
    where email = p_email;
  return jsonb_build_object('deletedIds', deleted_ids);
end;
$$;

revoke all on function public.amigos_excluir_historico_compra(text, text, text) from public, anon, authenticated;
grant execute on function public.amigos_excluir_historico_compra(text, text, text) to service_role;
notify pgrst, 'reload schema';
commit;
