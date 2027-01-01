-- Execute no Supabase SQL Editor antes de atualizar o servidor, depois de supabase-saques-admin.sql.
-- Permite ao ADM excluir um saque aprovado ou rejeitado, sem alterar saldo, caixa ou filas.
begin;

do $validation$
begin
  if to_regprocedure('public.amigos_decidir_saque(text,text,text,jsonb,text)') is null then
    raise exception 'Execute supabase-saques-admin.sql antes desta migracao';
  end if;
end;
$validation$;

create or replace function public.amigos_preservar_saques_simulados()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous_records jsonb := coalesce(nullif(old.user_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  next_records jsonb := coalesce(nullif(new.user_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  decision_write boolean := pg_catalog.current_setting('amigos.withdrawal_write', true) = '1';
  deleted_id text := coalesce(pg_catalog.current_setting('amigos.withdrawal_delete', true), '');
begin
  if jsonb_typeof(previous_records) <> 'array' or jsonb_typeof(next_records) <> 'array' then
    raise exception 'Histórico de saques inválido';
  end if;
  if deleted_id <> '' then
    select coalesce(jsonb_agg(previous.item order by previous.position), '[]'::jsonb) into previous_records
    from jsonb_array_elements(previous_records) with ordinality as previous(item, position)
    where not coalesce(previous.item->>'id' = deleted_id
      and previous.item->>'status' in ('aprovado', 'rejeitado'), false);
  end if;
  if jsonb_array_length(next_records) < jsonb_array_length(previous_records)
    or exists (
      select 1
      from jsonb_array_elements(previous_records) with ordinality as previous(item, position)
      where case when decision_write
        then (previous.item - 'status' - 'processedAt') is distinct from
          ((next_records->((previous.position - 1)::integer)) - 'status' - 'processedAt')
        else previous.item is distinct from next_records->((previous.position - 1)::integer)
      end
    ) then
    raise exception 'Não é permitido sobrescrever o histórico de saques';
  end if;
  return new;
end;
$$;

create or replace function public.amigos_excluir_saque(p_email text, p_id text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_data jsonb;
  records jsonb;
  item jsonb;
begin
  if p_id is null or p_id = '' then
    raise exception 'Identificador de saque inválido';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then
    return jsonb_build_object('error', 'WITHDRAWAL_NOT_FOUND');
  end if;
  records := coalesce(nullif(current_data->'withdrawals', 'null'::jsonb), '[]'::jsonb);
  if jsonb_typeof(records) <> 'array' then
    raise exception 'Histórico de saques inválido';
  end if;
  select value into item from jsonb_array_elements(records) where value->>'id' = p_id;
  if item is null then
    return jsonb_build_object('error', 'WITHDRAWAL_NOT_FOUND');
  end if;
  if coalesce(item->>'status', '') not in ('aprovado', 'rejeitado') then
    return jsonb_build_object('error', 'WITHDRAWAL_NOT_DELETABLE');
  end if;

  select coalesce(jsonb_agg(t.value order by t.ord), '[]'::jsonb) into records
  from jsonb_array_elements(records) with ordinality as t(value, ord)
  where t.value->>'id' is distinct from p_id;
  perform pg_catalog.set_config('amigos.withdrawal_delete', p_id, true);
  update public.amigos_usuarios
    set user_data = jsonb_set(current_data, '{withdrawals}', records, true)
    where email = p_email;
  perform pg_catalog.set_config('amigos.withdrawal_delete', '', true);
  return jsonb_build_object('withdrawals', records);
end;
$$;

revoke all on function public.amigos_excluir_saque(text, text) from public, anon, authenticated;
grant execute on function public.amigos_excluir_saque(text, text) to service_role;
notify pgrst, 'reload schema';
commit;
