-- Execute no Supabase antes de atualizar o servidor. Requer a tabela amigos_usuarios.
create table if not exists public.amigos_caixa (
  id uuid primary key,
  type text not null check (type in ('entrada', 'saida')),
  amount_cents integer not null check (amount_cents between 1 and 999999999),
  description text not null check (char_length(btrim(description)) between 1 and 300),
  occurred_at timestamptz not null,
  created_at timestamptz not null
);

alter table public.amigos_caixa add column if not exists purchase_id text;
create unique index if not exists amigos_caixa_purchase_id_unique
  on public.amigos_caixa (purchase_id) where purchase_id is not null;
alter table public.amigos_caixa enable row level security;
revoke all on table public.amigos_caixa from anon, authenticated;
grant select, insert on table public.amigos_caixa to service_role;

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
  current_data jsonb;
  current_purchase jsonb;
  purchase_index bigint;
begin
  if p_new_balance is distinct from p_previous_balance then
    raise exception 'A aprovação da compra não pode alterar o saldo';
  end if;

  select user_data into current_data
  from public.amigos_usuarios
  where email = p_email
  for update;

  if current_data is null then
    raise exception 'Usuário da compra não encontrado';
  end if;

  select item, ordinality - 1 into current_purchase, purchase_index
  from jsonb_array_elements(current_data->'state'->'positionPurchases') with ordinality as purchases(item, ordinality)
  where item->>'id' = p_purchase_id;

  if current_purchase is null
    or coalesce(current_purchase->>'status', 'pendente') <> p_previous_status
    or current_data->'state'->'balance' is distinct from p_previous_balance then
    raise exception 'Compra alterada por outra operação; recarregue o painel';
  end if;

  if (
    (current_purchase->>'unitValue')::integer in (5, 10)
    and (current_purchase->>'quantity')::bigint > 0
    and (current_purchase->>'unitValue')::bigint * (current_purchase->>'quantity')::bigint * 100
      = (p_entry->>'amount_cents')::bigint
  ) is not true then
    raise exception 'Valor da compra divergente';
  end if;

  current_data := jsonb_set(current_data,
    array['state', 'positionPurchases', purchase_index::text, 'status'], to_jsonb('aprovado'::text));
  current_data := jsonb_set(current_data,
    array['state', 'positionPurchases', purchase_index::text, 'approvedAt'], to_jsonb(p_approved_at), true);
  current_data := jsonb_set(current_data,
    array['state', 'positionPurchases', purchase_index::text, 'balanceCredited'], 'false'::jsonb, true);

  update public.amigos_usuarios
  set user_data = current_data
  where email = p_email;

  insert into public.amigos_caixa
    (id, type, amount_cents, description, occurred_at, created_at, purchase_id)
  values
    ((p_entry->>'id')::uuid, 'entrada', (p_entry->>'amount_cents')::integer,
     p_entry->>'description', (p_entry->>'occurred_at')::timestamptz,
     (p_entry->>'created_at')::timestamptz, p_purchase_id)
  on conflict (purchase_id) where purchase_id is not null do nothing;
end;
$$;

revoke all on function public.amigos_aprovar_compra_sem_credito(text, text, text, jsonb, jsonb, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_compra_sem_credito(text, text, text, jsonb, jsonb, bigint, jsonb)
  to service_role;
