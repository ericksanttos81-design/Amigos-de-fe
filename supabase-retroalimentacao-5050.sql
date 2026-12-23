-- Execute no Supabase DEPOIS de todos os scripts anteriores (caixa, ciclos, fila consolidada, etapa 3 e R$ 10 v2).
-- Não apaga nem altera dados existentes. Só afeta Etapas 3 aprovadas a partir da execução.
-- Regra: ao aprovar a Etapa 3 (retorno total mantido), 50% vai ao saldo do usuário e
-- 50% vira uma nova posição de retroalimentação no fim da fila geral (mesma sequência).
-- A saída do caixa continua sendo 100% do retorno, como antes.
begin;

create or replace function public.amigos_retroalimentacao_5050()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  entry jsonb;
  previous_entry jsonb;
  new_entries jsonb;
  old_balance numeric;
  new_balance numeric;
  delta numeric;
  latest bigint;
  event_time bigint;
  retro jsonb;
begin
  if pg_catalog.current_setting('amigos.test_reset', true) = '1' then return new; end if;
  old_balance := (old.user_data->'state'->>'balance')::numeric;
  new_balance := (new.user_data->'state'->>'balance')::numeric;
  if old_balance is null or new_balance is null then return new; end if;
  new_entries := coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(new_entries) is distinct from 'array' then return new; end if;
  for entry in select value from jsonb_array_elements(new_entries)
  loop
    if entry->'stage3Approved' is distinct from 'true'::jsonb then continue; end if;
    select value into previous_entry from jsonb_array_elements(coalesce(old.user_data->'state'->'cycleReentries', '[]'::jsonb))
      where value->>'id' = entry->>'id';
    if previous_entry is null or previous_entry->'stage3Approved' = 'true'::jsonb then continue; end if;
    delta := new_balance - old_balance;
    if delta <= 0 or delta * 100 <> trunc(delta * 100) or trunc(delta * 100) % 2 <> 0 then
      raise exception 'Crédito da etapa 3 inválido para a divisão 50/50';
    end if;
    select coalesce(max(value), 0) into latest from (
      select coalesce((p->>'approvedAt')::bigint, 0) as value from public.amigos_usuarios u
      cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
      where p->>'status' = 'aprovado'
      union all
      select coalesce((r->>'approvedAt')::bigint, 0) from public.amigos_usuarios u
      cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
      union all
      select coalesce((r->>'approvedAt')::bigint, 0) from jsonb_array_elements(new_entries) r
    ) times;
    event_time := greatest((extract(epoch from clock_timestamp()) * 1000)::bigint, latest + 1);
    if event_time > 9007199254740991 then raise exception 'Ordem da fila inválida'; end if;
    retro := jsonb_build_object(
      'id', pg_catalog.gen_random_uuid()::text, 'sourceType', 'reentry', 'sourceId', entry->>'id',
      'sourcePositionIndex', 0, 'unitValue', (entry->>'unitValue')::integer,
      'quantity', coalesce((entry->>'quantity')::integer, 1),
      'approvedAt', event_time, 'cycleApproved', false
    );
    new.user_data := jsonb_set(new.user_data, '{state,balance}', to_jsonb(old_balance + delta / 2));
    new.user_data := jsonb_set(new.user_data, '{state,cycleReentries}', new_entries || jsonb_build_array(retro), true);
    exit;
  end loop;
  return new;
end;
$$;

-- O nome começa com "amigos_r" para executar depois dos gatilhos de validação (amigos_preservar_*).
drop trigger if exists amigos_retroalimentacao_5050 on public.amigos_usuarios;
create trigger amigos_retroalimentacao_5050 before update on public.amigos_usuarios
for each row execute function public.amigos_retroalimentacao_5050();

-- Mesma função da Etapa 3 manual, devolvendo o estado depois do gatilho (saldo e recompras finais).
create or replace function public.amigos_aprovar_etapa3_ciclo(
  p_email text,
  p_entry_id text,
  p_approved_at bigint,
  p_previous_balance numeric,
  p_expected_credit numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  entries jsonb;
  entry jsonb;
  source jsonb;
  entry_index bigint;
  current_balance numeric;
  unit_value integer;
  quantity integer;
  source_slots integer;
begin
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then raise exception 'Usuário não encontrado'; end if;
  entries := coalesce(current_data->'state'->'cycleReentries', '[]'::jsonb);
  if jsonb_typeof(entries) <> 'array' then raise exception 'Histórico de recompras inválido'; end if;
  select item, ordinality - 1 into entry, entry_index
  from jsonb_array_elements(entries) with ordinality as records(item, ordinality)
  where item->>'id' = p_entry_id;
  if entry is null or (entry->>'approvedAt')::bigint is distinct from p_approved_at
    or (entry ? 'stage3Approved' and jsonb_typeof(entry->'stage3Approved') is distinct from 'boolean') then
    raise exception 'Posição da fila alterada ou inválida';
  end if;
  current_balance := (current_data->'state'->>'balance')::numeric;
  if current_balance is null or current_balance < 0 or current_balance * 100 <> trunc(current_balance * 100) then
    raise exception 'Saldo inválido';
  end if;
  if entry->'stage3Approved' = 'true'::jsonb then
    return jsonb_build_object('balance', current_balance, 'reentries', entries, 'duplicate', true);
  end if;
  if entry->>'sourceType' = 'purchase' then
    select item into source from jsonb_array_elements(current_data->'state'->'positionPurchases') as item
    where item->>'id' = entry->>'sourceId' and item->>'status' = 'aprovado';
    quantity := (source->>'quantity')::integer;
    source_slots := quantity;
  elsif entry->>'sourceType' = 'reentry' then
    select item into source from jsonb_array_elements(entries) as item where item->>'id' = entry->>'sourceId';
    quantity := case when source ? 'quantity' then (source->>'quantity')::integer else 1 end;
    source_slots := 1;
  else
    raise exception 'Tipo da posição de origem inválido';
  end if;
  unit_value := (source->>'unitValue')::integer;
  if source is null or unit_value is null or unit_value not in (5, 10)
    or (entry->>'unitValue')::integer is distinct from unit_value or quantity is null or quantity < 1
    or (entry->>'sourcePositionIndex')::integer is null or (entry->>'sourcePositionIndex')::integer < 0
    or (entry->>'sourcePositionIndex')::integer >= source_slots
    or p_expected_credit is distinct from unit_value::numeric * quantity * 2 then
    raise exception 'Posição de origem ou valor da etapa 3 inválido';
  end if;
  if current_balance is distinct from p_previous_balance then
    raise exception 'Saldo da conta foi alterado; atualize o armazenamento da aplicação';
  end if;
  current_balance := current_balance + unit_value::numeric * quantity * 2;
  entries := jsonb_set(entries, array[entry_index::text, 'stage3Approved'], 'true'::jsonb, true);
  current_data := jsonb_set(current_data, '{state,balance}', to_jsonb(current_balance));
  current_data := jsonb_set(current_data, '{state,cycleReentries}', entries, true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  select user_data into current_data from public.amigos_usuarios where email = p_email;
  return jsonb_build_object(
    'balance', (current_data->'state'->>'balance')::numeric,
    'reentries', current_data->'state'->'cycleReentries',
    'duplicate', false
  );
end;
$$;

revoke all on function public.amigos_retroalimentacao_5050() from public, anon, authenticated;
commit;
