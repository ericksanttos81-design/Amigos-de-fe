-- Execute após supabase-amigos-schema.sql e os scripts atuais de ciclos.
create or replace function public.amigos_excluir_conta(p_email text)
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
  if target_data->>'role' = 'admin' then raise exception 'Contas de ADM não podem ser excluídas'; end if;

  for entry in select email, user_data from public.amigos_usuarios where email <> target_email loop
    updated_data := entry.user_data;
    if lower(btrim(coalesce(updated_data->>'referredBy', ''))) = target_email then
      updated_data := updated_data - 'referredBy';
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

revoke all on function public.amigos_excluir_conta(text) from public, anon, authenticated;
grant execute on function public.amigos_excluir_conta(text) to service_role;
