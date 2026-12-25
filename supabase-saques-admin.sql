-- Execute no Supabase SQL Editor antes de atualizar o servidor, depois de
-- supabase-saques-simulados.sql e supabase-caixa-schema.sql.
create or replace function public.amigos_preservar_saques_simulados()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous_records jsonb := coalesce(nullif(old.user_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  next_records jsonb := coalesce(nullif(new.user_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  decision_write boolean := pg_catalog.current_setting('amigos.withdrawal_write', true) = '1';
begin
  if jsonb_typeof(previous_records) <> 'array' or jsonb_typeof(next_records) <> 'array' then
    raise exception 'Histórico de saques inválido';
  end if;
  if jsonb_array_length(next_records) < jsonb_array_length(previous_records)
    or exists (
      select 1
      from jsonb_array_elements(previous_records) with ordinality as previous(item, position)
      where case when decision_write
        then (previous.item - 'status' - 'processedAt') is distinct from
          ((next_records->((previous.position - 1)::integer)) - 'status' - 'processedAt')
        else previous.item is distinct from next_records->((previous.position - 1)::integer)
      end
    ) then
    raise exception 'Não é permitido sobrescrever o histórico de saques';
  end if;
  return new;    
end;
$$;

create or replace function public.amigos_decidir_saque(
  p_email text,
  p_id text,
  p_decision text,
  p_entry jsonb,
  p_processed_at text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  records jsonb;
  item jsonb;
  item_index integer;
  current_balance numeric;
  amount_cents integer;
  target_status text;
begin
  if p_decision not in ('approve', 'reject') then
    raise exception 'Decisão de saque inválida';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then
    raise exception 'Conta não encontrada';
  end if;
  records := coalesce(nullif(current_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  if jsonb_typeof(records) <> 'array' then
    raise exception 'Histórico de saques inválido';
  end if;
  current_balance := (current_data->'state'->>'balance')::numeric;
  if current_balance is null or current_balance < 0 or current_balance * 100 <> trunc(current_balance * 100) then
    raise exception 'Saldo de simulação inválido';
  end if;

  select (t.ord - 1)::integer, t.value into item_index, item
  from jsonb_array_elements(records) with ordinality as t(value, ord)
  where t.value->>'id' = p_id;
  if item is null then
    return jsonb_build_object('error', 'WITHDRAWAL_NOT_FOUND');
  end if;

  target_status := case when p_decision = 'approve' then 'aprovado' else 'rejeitado' end;
  if item->>'status' = target_status then
    return jsonb_build_object('withdrawal', item, 'withdrawals', records, 'balance', current_balance, 'duplicate', true);
  end if;
  if item->>'status' is distinct from 'pendente' then
    return jsonb_build_object('error', 'WITHDRAWAL_ALREADY_PROCESSED');
  end if;
  amount_cents := (item->>'amountCents')::integer;
  if amount_cents is null or amount_cents not between 3000 and 10000 then
    raise exception 'Valor do saque inválido';
  end if;

  if p_decision = 'approve' then
    if p_entry is null or p_entry->>'type' is distinct from 'saida'
      or (p_entry->>'amount_cents')::bigint is distinct from amount_cents::bigint then
      raise exception 'Lançamento do caixa inválido';
    end if;
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
    values (
      (p_entry->>'id')::uuid, 'saida', amount_cents,
      left(p_entry->>'description', 300),
      (p_entry->>'occurred_at')::timestamptz, (p_entry->>'created_at')::timestamptz
    );
  else
    current_balance := current_balance + amount_cents::numeric / 100;
    current_data := jsonb_set(current_data, '{state,balance}', to_jsonb(current_balance));
  end if;

  item := item || jsonb_build_object('status', target_status, 'processedAt', p_processed_at);
  records := jsonb_set(records, array[item_index::text], item);
  current_data := jsonb_set(current_data, '{withdrawals}', records, true);
  perform pg_catalog.set_config('amigos.withdrawal_write', '1', true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('withdrawal', item, 'withdrawals', records, 'balance', current_balance, 'duplicate', false);
end;
$$;

revoke all on function public.amigos_decidir_saque(text, text, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.amigos_decidir_saque(text, text, text, jsonb, text)
  to service_role;
