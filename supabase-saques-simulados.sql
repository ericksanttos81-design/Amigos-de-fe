-- Execute após supabase-amigos-schema.sql.
create or replace function public.amigos_solicitar_saque_simulado(
  p_email text,
  p_previous_balance numeric,
  p_pix_key jsonb,
  p_withdrawal jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  column_pix jsonb;
  current_pix jsonb;
  records jsonb;
  existing jsonb;
  current_balance numeric;
  amount_cents integer;
  fee_cents integer;
  request_id text;
begin
  select user_data, to_jsonb(u)->'pix_key'
    into current_data, column_pix
  from public.amigos_usuarios as u
  where email = p_email
  for update;
  if current_data is null then
    raise exception 'Conta não encontrada';
  end if;

  request_id := p_withdrawal->>'id';
  amount_cents := (p_withdrawal->>'amountCents')::integer;
  if request_id is null or request_id !~ '^[a-zA-Z0-9_-]{1,128}$'
    or amount_cents is null or amount_cents not between 3000 and 10000 then
    raise exception 'Solicitação inválida';
  end if;
  records := coalesce(current_data->'withdrawals', '[]'::jsonb);
  if jsonb_typeof(records) <> 'array' then
    raise exception 'Histórico de saques inválido';
  end if;
  current_balance := (current_data->'state'->>'balance')::numeric;
  if current_balance is null or current_balance < 0 or current_balance * 100 <> trunc(current_balance * 100) then
    raise exception 'Saldo de simulação inválido';
  end if;

  select item into existing
  from jsonb_array_elements(records) as item
  where item->>'id' = request_id;
  if existing is not null then
    if (existing->>'amountCents')::integer is distinct from amount_cents then
      return jsonb_build_object('error', 'WITHDRAWAL_ID_REUSED');
    end if;
    return jsonb_build_object('withdrawal', existing, 'balance', current_balance, 'withdrawals', records, 'duplicate', true);
  end if;

  current_pix := coalesce(nullif(column_pix, 'null'::jsonb), current_data->'pixKey');
  if current_pix is null or current_pix is distinct from p_pix_key
    or p_withdrawal->'pixKey' is distinct from p_pix_key then
    raise exception 'Chave Pix da conta indisponível ou alterada';
  end if;
  fee_cents := (amount_cents * 6 + 50) / 100;
  if current_balance is distinct from p_previous_balance then
    raise exception 'Saldo da conta foi alterado; atualize o armazenamento da aplicação';
  end if;
  if current_balance * 100 < amount_cents then
    return jsonb_build_object('error', 'WITHDRAWAL_INSUFFICIENT_BALANCE');
  end if;
  if (p_withdrawal->>'amount')::numeric is distinct from amount_cents::numeric / 100
    or (p_withdrawal->>'fee')::numeric is distinct from fee_cents::numeric / 100
    or (p_withdrawal->>'netAmount')::numeric is distinct from (amount_cents - fee_cents)::numeric / 100
    or p_withdrawal->>'status' is distinct from 'pendente'
    or p_withdrawal->'simulated' is distinct from 'true'::jsonb then
    raise exception 'Saldo ou dados do saque simulado inválidos';
  end if;

  current_balance := current_balance - amount_cents::numeric / 100;
  current_data := jsonb_set(current_data, '{state,balance}', to_jsonb(current_balance));
  records := records || jsonb_build_array(p_withdrawal);
  current_data := jsonb_set(current_data, '{withdrawals}', records, true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('withdrawal', p_withdrawal, 'balance', current_balance, 'withdrawals', records, 'duplicate', false);
end;
$$;

create or replace function public.amigos_preservar_saques_simulados()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous_records jsonb := coalesce(nullif(old.user_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  next_records jsonb := coalesce(nullif(new.user_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
begin
  if jsonb_typeof(previous_records) <> 'array' or jsonb_typeof(next_records) <> 'array' then
    raise exception 'Histórico de saques inválido';
  end if;
  if jsonb_array_length(next_records) < jsonb_array_length(previous_records)
    or exists (
      select 1
      from jsonb_array_elements(previous_records) with ordinality as previous(item, position)
      where previous.item is distinct from next_records->((previous.position - 1)::integer)
    ) then
    raise exception 'Não é permitido sobrescrever o histórico de saques';
  end if;
  return new;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_preservar_saques_simulados'
      and not tgisinternal
  ) then
    create trigger amigos_preservar_saques_simulados
      before update on public.amigos_usuarios
      for each row execute function public.amigos_preservar_saques_simulados();
  end if;
end;
$$;

revoke all on function public.amigos_solicitar_saque_simulado(text, numeric, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_solicitar_saque_simulado(text, numeric, jsonb, jsonb)
  to service_role;
revoke all on function public.amigos_preservar_saques_simulados()
  from public, anon, authenticated;
