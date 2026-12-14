-- Execute no Supabase antes de atualizar o servidor.
create or replace function public.amigos_aprovar_posicao_ciclo_total(
  p_email text,
  p_purchase_id text,
  p_position_index integer,
  p_approved_at bigint,
  p_previous_balance numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  purchase jsonb;
  purchase_index bigint;
  approvals jsonb;
  current_balance numeric;
  unit_value integer;
  quantity integer;
begin
  select user_data into current_data
  from public.amigos_usuarios
  where email = p_email
  for update;
  if current_data is null then
    raise exception 'Usuário não encontrado';
  end if;

  select item, ordinality - 1 into purchase, purchase_index
  from jsonb_array_elements(current_data->'state'->'positionPurchases') with ordinality as purchases(item, ordinality)
  where item->>'id' = p_purchase_id;
  if purchase is null or purchase->>'status' is distinct from 'aprovado'
    or coalesce((purchase->>'approvedAt')::bigint, 0) is distinct from p_approved_at then
    raise exception 'A posição da fila foi alterada';
  end if;
  unit_value := (purchase->>'unitValue')::integer;
  quantity := (purchase->>'quantity')::integer;
  if unit_value is null or unit_value not in (5, 10) or quantity is null
    or p_position_index is null or p_position_index < 0 or p_position_index >= quantity
    or purchase->'balanceCredited' is distinct from 'false'::jsonb then
    raise exception 'Posição não disponível para crédito';
  end if;
  approvals := coalesce(purchase->'cycleApprovals', '[]'::jsonb);
  if jsonb_typeof(approvals) <> 'array' then
    raise exception 'Histórico de aprovações inválido';
  end if;
  current_balance := (current_data->'state'->>'balance')::numeric;
  if current_balance is null or current_balance < 0 or current_balance * 100 <> trunc(current_balance * 100) then
    raise exception 'Saldo inválido';
  end if;
  if approvals @> jsonb_build_array(p_position_index) then
    return jsonb_build_object('balance', current_balance, 'cycleApprovals', approvals, 'duplicate', true);
  end if;
  if current_balance is distinct from p_previous_balance then
    raise exception 'Saldo da conta foi alterado; atualize o armazenamento da aplicação';
  end if;

  current_balance := current_balance + unit_value::numeric * quantity;
  approvals := approvals || jsonb_build_array(p_position_index);
  current_data := jsonb_set(current_data, '{state,balance}', to_jsonb(current_balance));
  current_data := jsonb_set(current_data,
    array['state', 'positionPurchases', purchase_index::text, 'cycleApprovals'], approvals, true);
  update public.amigos_usuarios set user_data = current_data where email = p_email;
  return jsonb_build_object('balance', current_balance, 'cycleApprovals', approvals, 'duplicate', false);
end;
$$;

create or replace function public.amigos_aprovar_posicao_ciclo_sair_fila(
  p_email text,
  p_purchase_id text,
  p_position_index integer,
  p_approved_at bigint,
  p_previous_balance numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  result jsonb;
  current_data jsonb;
  purchase jsonb;
  purchase_index bigint;
  departures jsonb;
begin
  result := public.amigos_aprovar_posicao_ciclo_total(
    p_email, p_purchase_id, p_position_index, p_approved_at, p_previous_balance
  );
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  select item, ordinality - 1 into purchase, purchase_index
  from jsonb_array_elements(current_data->'state'->'positionPurchases') with ordinality as purchases(item, ordinality)
  where item->>'id' = p_purchase_id;
  departures := coalesce(purchase->'cycleDepartures', '[]'::jsonb);
  if jsonb_typeof(departures) <> 'array' or not (result->'cycleApprovals' @> departures) then
    raise exception 'Histórico de saídas da fila inválido';
  end if;
  if (result->>'duplicate')::boolean is false then
    departures := departures || jsonb_build_array(p_position_index);
    current_data := jsonb_set(current_data,
      array['state', 'positionPurchases', purchase_index::text, 'cycleDepartures'], departures, true);
    update public.amigos_usuarios set user_data = current_data where email = p_email;
  end if;
  return result || jsonb_build_object('cycleDepartures', departures);
end;
$$;

create or replace function public.amigos_preservar_aprovacoes_ciclo()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous_purchase jsonb;
  next_purchase jsonb;
  previous_approvals jsonb;
  previous_departures jsonb;
begin
  if pg_catalog.current_setting('amigos.test_reset', true) = '1' then
    return new;
  end if;
  for previous_purchase in
    select item from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) as item
  loop
    previous_approvals := coalesce(previous_purchase->'cycleApprovals', '[]'::jsonb);
    previous_departures := coalesce(previous_purchase->'cycleDepartures', '[]'::jsonb);
    if jsonb_typeof(previous_approvals) <> 'array' or jsonb_typeof(previous_departures) <> 'array'
      or not (previous_approvals @> previous_departures) then
      raise exception 'Histórico de aprovações inválido';
    end if;
    if jsonb_array_length(previous_approvals) > 0 or jsonb_array_length(previous_departures) > 0 then
      select item into next_purchase
      from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) as item
      where item->>'id' = previous_purchase->>'id';
      if next_purchase is null or jsonb_typeof(next_purchase->'cycleApprovals') is distinct from 'array'
        or not (next_purchase->'cycleApprovals' @> previous_approvals)
        or (jsonb_array_length(previous_departures) > 0 and
          (jsonb_typeof(next_purchase->'cycleDepartures') is distinct from 'array'
            or not (next_purchase->'cycleDepartures' @> previous_departures))) then
        raise exception 'Não é permitido sobrescrever aprovações de ciclos';
      end if;
    end if;
  end loop;
  return new;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_preservar_aprovacoes_ciclo'
      and not tgisinternal
  ) then
    create trigger amigos_preservar_aprovacoes_ciclo
      before update on public.amigos_usuarios
      for each row execute function public.amigos_preservar_aprovacoes_ciclo();
  end if;
end;
$$;

revoke all on function public.amigos_aprovar_posicao_ciclo_total(text, text, integer, bigint, numeric)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_posicao_ciclo_total(text, text, integer, bigint, numeric)
  to service_role;
revoke all on function public.amigos_aprovar_posicao_ciclo_sair_fila(text, text, integer, bigint, numeric)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_posicao_ciclo_sair_fila(text, text, integer, bigint, numeric)
  to service_role;
revoke all on function public.amigos_preservar_aprovacoes_ciclo()
  from public, anon, authenticated;
