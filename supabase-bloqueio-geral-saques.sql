-- Executar após supabase-amigos-schema.sql e supabase-bloqueio-saque-retro.sql.
begin;

insert into public.amigos_configuracoes (setting_name, setting_value)
values ('withdrawal_lock', '{"blocked":false}'::jsonb)
on conflict (setting_name) do nothing;

create or replace function public.amigos_solicitar_saque_com_bloqueio_geral(
  p_email text,
  p_previous_balance numeric,
  p_pix_key jsonb,
  p_withdrawal jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  config jsonb;
begin
  select setting_value into config
  from public.amigos_configuracoes
  where setting_name = 'withdrawal_lock'
  for share;

  if config is null or jsonb_typeof(config->'blocked') is distinct from 'boolean' then
    raise exception 'Configuração de bloqueio de saques ausente ou inválida';
  end if;
  if (config->>'blocked')::boolean then
    return jsonb_build_object('error', 'WITHDRAWAL_SCHEDULE_BLOCKED');
  end if;
  return public.amigos_solicitar_saque_com_bloqueio_retro(
    p_email, p_previous_balance, p_pix_key, p_withdrawal
  );
end;
$$;

revoke all on function public.amigos_solicitar_saque_com_bloqueio_geral(text, numeric, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_solicitar_saque_com_bloqueio_geral(text, numeric, jsonb, jsonb)
  to service_role;

notify pgrst, 'reload schema';
commit;
