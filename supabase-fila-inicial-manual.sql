-- Revise antes de executar, com todos os servidores da aplicação parados.
-- Requer as migrações locais de fila consolidada, caixa separado e etapa 3.
-- Atualize o servidor antes de religá-lo. Não remove nem reclassifica históricos.
begin;

create or replace function public.amigos_identificar_fila_inicial()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  previous_item jsonb;
  next_item jsonb;
begin
  if pg_catalog.current_setting('amigos.test_reset', true) = '1' then return new; end if;
  for previous_item in
    select item from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
  loop
    select item into next_item
    from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->>'id' = previous_item->>'id';
    if next_item is null then continue; end if;
    if previous_item ? 'queueOrigin'
       and next_item->'queueOrigin' is distinct from previous_item->'queueOrigin' then
      raise exception 'Não é permitido sobrescrever a origem da fila';
    end if;
  end loop;
  return new;
end;
$$;

do $migration$
begin
  if not exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_identificar_fila_inicial' and not tgisinternal
  ) then
    create trigger amigos_identificar_fila_inicial before update on public.amigos_usuarios
      for each row execute function public.amigos_identificar_fila_inicial();
  elsif not exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and tgname = 'amigos_identificar_fila_inicial' and not tgisinternal
      and tgfoid = 'public.amigos_identificar_fila_inicial()'::regprocedure
      and tgenabled in ('O', 'A')
  ) then
    raise exception 'Gatilho da fila inicial incompatível';
  end if;
end;
$migration$;

create or replace function public.amigos_confirmar_fila_inicial(p_email text, p_purchase_id text)
returns void language plpgsql security invoker set search_path = ''
as $$
declare
  data jsonb;
  purchase jsonb;
  purchase_index bigint;
begin
  select user_data into data from public.amigos_usuarios where email = p_email for update;
  if data is null then raise exception 'Usuário não encontrado'; end if;
  if (select count(*) from jsonb_array_elements(coalesce(data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' = p_purchase_id) <> 1 then
    raise exception 'Identificador da compra ausente ou duplicado';
  end if;
  select item, ordinality - 1 into purchase, purchase_index
  from jsonb_array_elements(data->'state'->'positionPurchases') with ordinality as records(item, ordinality)
  where item->>'id' = p_purchase_id;
  if purchase->>'status' is distinct from 'aprovado'
     or purchase->>'unitValue' is distinct from '5'
     or purchase->>'source' = 'referral_bonus'
     or purchase ? 'cycleUnlockBlockId'
     or (purchase ? 'queueOrigin' and purchase->>'queueOrigin' is distinct from 'initial') then
    raise exception 'Compra incompatível com a revisão da fila inicial';
  end if;
  if purchase->>'queueOrigin' = 'initial' then return; end if;
  data := jsonb_set(data, array['state', 'positionPurchases', purchase_index::text, 'queueOrigin'],
    to_jsonb('initial'::text), true);
  update public.amigos_usuarios set user_data = data where email = p_email;
end;
$$;

-- A implementação instalada deve conter exatamente o início esperado; caso
-- contrário, a transação inteira é revertida e a versão deve ser revisada.
do $migration$
declare
  signature text;
  definition text;
  guard text;
  start_at integer;
  start_marker text[];
begin
  foreach signature in array array[
    'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)',
    'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)',
    'public.amigos_etapa3_consolidada_automatica(text,text,bigint,text,text,jsonb)'
  ] loop
    if pg_catalog.to_regprocedure(signature) is null then raise exception 'Função ausente: %', signature; end if;
    definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(signature));
    guard := case when signature like 'public.amigos_caixa_separado_passo(%'
      then E'  -- fila inicial manual: somente R$ 5\n  if p_cycle = 5 then return jsonb_build_object(''status'', ''disabled''); end if;\n'
      else E'  -- fila inicial manual: automático desativado\n  return jsonb_build_object(''status'', ''disabled'');\n' end;
    if strpos(definition, guard) = 0 then
      start_marker := regexp_match(definition, E'\n[ \\t]*begin\\r?\n');
      if start_marker is null then raise exception 'Versão incompatível: %', signature; end if;
      start_at := strpos(definition, start_marker[1]);
      definition := overlay(definition placing guard from start_at + length(start_marker[1]) for 0);
      execute definition;
    end if;
  end loop;
end;
$migration$;

create or replace function public.amigos_regra_fila_inicial_manual()
returns boolean language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    exists (select 1 from pg_catalog.pg_trigger
      where tgrelid = pg_catalog.to_regclass('public.amigos_usuarios')
        and tgname = 'amigos_identificar_fila_inicial' and not tgisinternal and tgenabled in ('O', 'A')
        and tgfoid = pg_catalog.to_regprocedure('public.amigos_identificar_fila_inicial()'))
    and exists (select 1 from pg_catalog.pg_trigger
      where tgrelid = pg_catalog.to_regclass('public.amigos_usuarios')
        and tgname = 'amigos_marcar_fila_consolidada' and not tgisinternal and tgenabled in ('O', 'A'))
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_automatico_passo_legado(text,text,text,integer,bigint,text,jsonb)')),
      E'  -- fila inicial manual: automático desativado\n  return jsonb_build_object(''status'', ''disabled'');\n') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_caixa_separado_passo(text,text,text,integer,bigint,text,jsonb,integer)')),
      E'  -- fila inicial manual: somente R$ 5\n  if p_cycle = 5 then return jsonb_build_object(''status'', ''disabled''); end if;\n') > 0
    and strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      'public.amigos_etapa3_consolidada_automatica(text,text,bigint,text,text,jsonb)')),
      E'  -- fila inicial manual: automático desativado\n  return jsonb_build_object(''status'', ''disabled'');\n') > 0,
    false)
$$;

revoke all on function public.amigos_identificar_fila_inicial() from public, anon, authenticated;
revoke all on function public.amigos_confirmar_fila_inicial(text, text) from public, anon, authenticated;
revoke all on function public.amigos_regra_fila_inicial_manual() from public, anon, authenticated;
grant execute on function public.amigos_confirmar_fila_inicial(text, text) to service_role;
grant execute on function public.amigos_regra_fila_inicial_manual() to service_role;
commit;

-- Após revisar cada origem, com o servidor parado, execute individualmente:
-- select public.amigos_confirmar_fila_inicial('email', 'id-da-compra');
-- Reinicie o servidor depois da revisão para atualizar sua cópia em memória.
-- Esta consulta apenas lista possíveis compras históricas para revisão:
select u.email, u.name, p.item->>'id' as purchase_id, p.item as purchase
from public.amigos_usuarios u
cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p(item)
where p.item->>'status' = 'aprovado' and p.item->>'unitValue' = '5'
  and p.item->>'source' is distinct from 'referral_bonus'
  and not (p.item ? 'cycleUnlockBlockId') and not (p.item ? 'queueOrigin');
