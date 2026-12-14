-- Execute após atualizar os scripts de aprovação, recompra e exclusão de ciclos.
grant delete on table public.amigos_caixa to service_role;

create or replace function public.amigos_zerar_testes()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  states jsonb;
begin
  perform 1 from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuração do caixa não encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;

  perform pg_catalog.set_config('amigos.test_reset', '1', true);
  perform pg_catalog.set_config('amigos.cycle_block_write', '1', true);
  -- Garante o reset mesmo que triggers de proteção antigos (sem o bypass de teste) estejam instalados.
  alter table public.amigos_usuarios disable trigger user;
  update public.amigos_usuarios
  set user_data = jsonb_set(user_data, '{state}',
    ((case when jsonb_typeof(user_data->'state') = 'object' then user_data->'state' else '{}'::jsonb end)
      - 'manualCycleBlock' - 'creditCycles') ||
    jsonb_build_object(
      'positionPurchases', '[]'::jsonb,
      'cycleReentries', '[]'::jsonb,
      'cycleDeletions', '[]'::jsonb,
      'positions', '[]'::jsonb,
      'dailyPositionPurchases', '[]'::jsonb,
      'needsNextCycle', false
    ) ||
    case when user_data->>'role' = 'admin'
      and user_data->'adminAccessProvisioned' = 'true'::jsonb
      and lower(btrim(coalesce(nullif(user_data->>'email', ''), email))) = 'ericksanttos81@gmail.com'
      then '{}'::jsonb else '{"balance":0}'::jsonb end
  )
  where email is not null;
  delete from public.amigos_caixa where id is not null;
  alter table public.amigos_usuarios enable trigger user;
  select coalesce(jsonb_object_agg(email, user_data->'state'), '{}'::jsonb)
    into states from public.amigos_usuarios;
  return jsonb_build_object('states', states);
end;
$$;

revoke all on function public.amigos_zerar_testes() from public, anon, authenticated;
grant execute on function public.amigos_zerar_testes() to service_role;
