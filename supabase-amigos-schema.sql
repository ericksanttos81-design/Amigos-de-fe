create table if not exists public.amigos_usuarios (
  email text primary key check (email = lower(email)),
  name text not null default '',
  cpf text,
  pix_key jsonb,
  user_data jsonb not null check (jsonb_typeof(user_data) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.amigos_usuarios add column if not exists cpf text;

update public.amigos_usuarios
set cpf = nullif(regexp_replace(
  coalesce(
    nullif(user_data->>'cpf', ''),
    case when pix_key->>'type' = 'cpf' then pix_key->>'value' end
  ),
  '[^0-9]',
  '',
  'g'
), '')
where cpf is null and (
  user_data->>'cpf' is not null or pix_key->>'type' = 'cpf'
);

create unique index if not exists amigos_usuarios_cpf_unique
  on public.amigos_usuarios (cpf)
  where cpf is not null;

alter table public.amigos_usuarios enable row level security;

revoke all on table public.amigos_usuarios from anon, authenticated;
grant select, insert, update, delete on table public.amigos_usuarios to service_role;

create table if not exists public.amigos_configuracoes (
  setting_name text primary key,
  setting_value jsonb not null check (jsonb_typeof(setting_value) = 'object'),
  updated_at timestamptz not null default now()
);

alter table public.amigos_configuracoes enable row level security;

revoke all on table public.amigos_configuracoes from anon, authenticated;
grant select, insert, update, delete on table public.amigos_configuracoes to service_role;

create table if not exists public.amigos_pix_config (
  setting_name text primary key,
  setting_value jsonb not null check (jsonb_typeof(setting_value) = 'object'),
  updated_at timestamptz not null default now()
);

alter table public.amigos_pix_config enable row level security;

revoke all on table public.amigos_pix_config from anon, authenticated;
grant select, insert, update, delete on table public.amigos_pix_config to service_role;
