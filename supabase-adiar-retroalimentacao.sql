-- Requer a fila operacional existente. Nao altera caixa, saldos ou bloqueios.
-- Revise e teste em banco isolado antes de aplicar o arquivo inteiro.
begin;

create function public.amigos_fila_operacional_adiar(p_id uuid, p_revision bigint)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare item public.amigos_fila_operacional%rowtype;
begin
  if p_id is null or p_revision is null or p_revision < 0
    or p_revision >= 9007199254740991 then
    raise exception 'Identificacao da fila operacional invalida';
  end if;
  perform public.amigos_fila_operacional_sincronizar();
  select * into item from public.amigos_fila_operacional where id = p_id and active for update;
  if not found then raise exception 'Posicao nao encontrada; atualize a fila'; end if;
  if item.stage <> 'retro' or item.revision <> p_revision then
    raise exception 'Posicao alterada; atualize a fila';
  end if;
  if exists (
    select 1 from public.amigos_fila_operacional f
    where f.active and f.unit_value = item.unit_value and f.stage = 'retro'
      and f.queue_order < item.queue_order
  ) then raise exception 'Somente a primeira posicao da retroalimentacao pode ser adiada'; end if;
  update public.amigos_fila_operacional set
    queue_order = nextval('public.amigos_fila_operacional_ordem'),
    revision = revision + 1, last_revision = null, last_stage = null
  where id = p_id;
  return jsonb_build_object('deferred', true);
end;
$$;

revoke all on function public.amigos_fila_operacional_adiar(uuid, bigint) from public, anon, authenticated;
grant execute on function public.amigos_fila_operacional_adiar(uuid, bigint) to service_role;
notify pgrst, 'reload schema';
commit;
