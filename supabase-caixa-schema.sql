create table if not exists public.amigos_caixa (
  id uuid primary key,
  type text not null check (type in ('entrada', 'saida')),
  amount_cents integer not null check (amount_cents between 1 and 999999999),
  description text not null check (char_length(btrim(description)) between 1 and 300),
  occurred_at timestamptz not null,
  created_at timestamptz not null
);

alter table public.amigos_caixa enable row level security;
revoke all on table public.amigos_caixa from anon, authenticated;
grant select, insert on table public.amigos_caixa to service_role;
