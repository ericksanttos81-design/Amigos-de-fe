-- Executar depois de supabase-fila-operacional.sql e supabase-saques-simulados.sql.
-- Testar em banco isolado antes de aplicar ao banco ativo.
-- Reaplicar este arquivo se supabase-saques-simulados.sql for executado novamente.
begin;

create or replace function public.amigos_solicitar_saque_com_bloqueio_retro(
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
begin
  perform public.amigos_fila_operacional_sincronizar();
  if exists (
    select 1
    from public.amigos_fila_operacional f
    where f.active and f.stage = 'retro'
      and f.email = lower(btrim(p_email))
      and f.queue_order = (
        select min(head.queue_order)
        from public.amigos_fila_operacional head
        where head.active and head.stage = 'retro' and head.unit_value = f.unit_value
      )
  ) then
    return jsonb_build_object('error', 'WITHDRAWAL_RETRO_BLOCKED');
  end if;
  return public.amigos_solicitar_saque_simulado(p_email, p_previous_balance, p_pix_key, p_withdrawal);
end;
$$;

revoke all on function public.amigos_solicitar_saque_simulado(text, numeric, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.amigos_solicitar_saque_com_bloqueio_retro(text, numeric, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.amigos_solicitar_saque_com_bloqueio_retro(text, numeric, jsonb, jsonb)
  to service_role;

notify pgrst, 'reload schema';
commit;
