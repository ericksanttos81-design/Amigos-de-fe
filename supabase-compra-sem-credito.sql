-- Execute após supabase-caixa-compras.sql, antes de atualizar o servidor.
create or replace function public.amigos_aprovar_compra_sem_credito(
  p_email text,
  p_purchase_id text,
  p_previous_status text,
  p_previous_balance jsonb,
  p_new_balance jsonb,
  p_approved_at bigint,
  p_entry jsonb
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  purchase_index bigint;
begin
  if p_new_balance is distinct from p_previous_balance then
    raise exception 'A aprovação da compra não pode alterar o saldo';
  end if;

  perform public.amigos_aprovar_compra_caixa(
    p_email, p_purchase_id, p_previous_status, p_previous_balance,
    p_new_balance, p_approved_at, p_entry
  );

  select ordinality - 1 into purchase_index
  from public.amigos_usuarios,
    jsonb_array_elements(user_data->'state'->'positionPurchases') with ordinality as purchases(item, ordinality)
  where email = p_email and item->>'id' = p_purchase_id;

  if purchase_index is null then
    raise exception 'Compra não encontrada após aprovação';
  end if;

  update public.amigos_usuarios
  set user_data = jsonb_set(user_data,
    array['state', 'positionPurchases', purchase_index::text, 'balanceCredited'],
    'false'::jsonb, true)
  where email = p_email;
end;
$$;

revoke all on function public.amigos_aprovar_compra_sem_credito(text, text, text, jsonb, jsonb, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_compra_sem_credito(text, text, text, jsonb, jsonb, bigint, jsonb)
  to service_role;
