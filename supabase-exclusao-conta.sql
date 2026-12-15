-- Execute após supabase-amigos-schema.sql e os scripts atuais de ciclos.
begin;
select pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
lock table public.amigos_usuarios in share row exclusive mode;

create table if not exists public.amigos_contas_excluidas (
  account_generation uuid primary key
);

alter table public.amigos_contas_excluidas enable row level security;
revoke all on table public.amigos_contas_excluidas from public, anon, authenticated;
grant select, insert on table public.amigos_contas_excluidas to service_role;

update public.amigos_usuarios
set user_data = jsonb_set(user_data, '{accountGeneration}', to_jsonb(gen_random_uuid()::text))
where not (user_data ? 'accountGeneration');

create or replace function public.amigos_proteger_geracao_conta()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  generation uuid;
begin
  if tg_op = 'DELETE' then
    generation := (old.user_data->>'accountGeneration')::uuid;
    if generation is null then raise exception 'Conta sem identificação de geração'; end if;
    insert into public.amigos_contas_excluidas (account_generation) values (generation)
      on conflict do nothing;
    return old;
  end if;

  generation := (new.user_data->>'accountGeneration')::uuid;
  if generation is null then raise exception 'Conta sem identificação de geração'; end if;
  if exists (select 1 from public.amigos_contas_excluidas where account_generation = generation) then
    raise exception 'Conta excluída ou dados desatualizados' using errcode = 'P0001';
  end if;
  if tg_op = 'INSERT' and new.user_data ? 'referredByGeneration' and not exists (
    select 1 from public.amigos_usuarios
    where email = lower(btrim(new.user_data->>'referredBy'))
      and user_data->>'accountGeneration' = new.user_data->>'referredByGeneration'
  ) then
    raise exception 'O link de indicação não está mais disponível' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and old.user_data->>'accountGeneration' is distinct from generation::text then
    raise exception 'Não é permitido substituir outra geração de conta' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and (
    (new.user_data->>'referredBy' is not null
      and new.user_data->>'referredBy' is distinct from old.user_data->>'referredBy')
    or (jsonb_typeof(new.user_data->'referrals') = 'array'
      and not coalesce(
        case when jsonb_typeof(old.user_data->'referrals') = 'array' then old.user_data->'referrals' end,
        '[]'::jsonb
      ) @> (new.user_data->'referrals'))
  ) then
    raise exception 'Referências de indicação desatualizadas' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists amigos_proteger_geracao_conta on public.amigos_usuarios;
create trigger amigos_proteger_geracao_conta
  before insert or update or delete on public.amigos_usuarios
  for each row execute function public.amigos_proteger_geracao_conta();

drop function if exists public.amigos_excluir_conta(text);
create or replace function public.amigos_excluir_conta(p_email text, p_generation uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  target_email text := lower(btrim(p_email));
  target_data jsonb;
  entry record;
  updated_data jsonb;
  filtered_referrals jsonb;
  deleted_count integer;
begin
  if target_email is null or target_email = '' or target_email = 'ericksanttos81@gmail.com' then
    raise exception 'Conta inválida ou protegida';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  select user_data into target_data from public.amigos_usuarios where email = target_email for update;
  if target_data is not null and (target_data->>'accountGeneration')::uuid is distinct from p_generation then
    raise exception 'Conta alterada; atualize o painel e tente novamente';
  end if;
  if target_data->>'role' = 'admin' then raise exception 'Contas de ADM não podem ser excluídas'; end if;

  for entry in select email, user_data from public.amigos_usuarios where email <> target_email loop
    updated_data := entry.user_data;
    if lower(btrim(coalesce(updated_data->>'referredBy', ''))) = target_email then
      updated_data := updated_data - 'referredBy' - 'referredByGeneration';
    end if;
    if jsonb_typeof(updated_data->'referrals') = 'array' then
      select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb) into filtered_referrals
      from jsonb_array_elements(updated_data->'referrals') with ordinality as records(item, ordinal)
      where lower(btrim(coalesce(
        case jsonb_typeof(item)
          when 'string' then item #>> '{}'
          when 'object' then item->>'email'
        end, ''))) <> target_email;
      if filtered_referrals is distinct from updated_data->'referrals' then
        updated_data := jsonb_set(updated_data, '{referrals}', filtered_referrals);
      end if;
    end if;
    if updated_data is distinct from entry.user_data then
      update public.amigos_usuarios set user_data = updated_data where email = entry.email;
    end if;
  end loop;

  delete from public.amigos_usuarios where email = target_email;
  get diagnostics deleted_count = row_count;
  insert into public.amigos_configuracoes (setting_name, setting_value, updated_at)
  values ('users_store_initialized', '{"initialized":true}'::jsonb, now())
  on conflict (setting_name) do update
    set setting_value = excluded.setting_value, updated_at = excluded.updated_at;
  return jsonb_build_object('deleted', deleted_count = 1);
end;
$$;

revoke all on function public.amigos_excluir_conta(text, uuid) from public, anon, authenticated;
grant execute on function public.amigos_excluir_conta(text, uuid) to service_role;
notify pgrst, 'reload schema';
commit;
