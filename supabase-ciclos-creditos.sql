-- Execute após supabase-caixa-compras.sql e antes de ativar os ciclos.
create or replace function public.amigos_aprovar_compra_com_ciclos(
  p_email text,
  p_purchase_id text,
  p_previous_status text,
  p_previous_balance jsonb,
  p_new_balance jsonb,
  p_approved_at bigint,
  p_entry jsonb,
  p_before_state jsonb,
  p_after_state jsonb
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_state jsonb;
begin
  select user_data->'state' into current_state
  from public.amigos_usuarios
  where email = p_email
  for update;

  if current_state is null
    or current_state->'positions' is distinct from p_before_state->'positions'
    or current_state->'creditCycles' is distinct from p_before_state->'creditCycles'
    or current_state->'nextPositionId' is distinct from p_before_state->'nextPositionId' then
    raise exception 'Ciclos alterados por outra operação; recarregue o painel';
  end if;

  perform public.amigos_aprovar_compra_caixa(
    p_email, p_purchase_id, p_previous_status, p_previous_balance,
    p_new_balance, p_approved_at, p_entry
  );

  update public.amigos_usuarios
  set user_data = jsonb_set(
    jsonb_set(user_data, '{state,positions}', p_after_state->'positions'),
    '{state,creditCycles}', p_after_state->'creditCycles', true
  )
  where email = p_email;
end;
$$;

revoke all on function public.amigos_aprovar_compra_com_ciclos(text, text, text, jsonb, jsonb, bigint, jsonb, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_compra_com_ciclos(text, text, text, jsonb, jsonb, bigint, jsonb, jsonb, jsonb)
  to service_role;
