-- Execute no SQL Editor do Supabase após supabase-amigos-schema.sql e
-- supabase-caixa-compras.sql e antes de ativar o recompromisso no painel.
-- A aprovação e a entrada no caixa são registradas na mesma transação.
create or replace function public.amigos_preservar_recompromisso()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if pg_catalog.current_setting('amigos.recommitment_write', true) is distinct from '1'
    and (new.user_data->'recommitments' is distinct from old.user_data->'recommitments'
      or new.user_data->'recommitmentConfig' is distinct from old.user_data->'recommitmentConfig') then
    raise exception 'Recompromisso alterado por outra operação';
  end if;
  return new;
end;
$$;

drop trigger if exists amigos_preservar_recompromisso on public.amigos_usuarios;
create trigger amigos_preservar_recompromisso before update on public.amigos_usuarios
for each row execute function public.amigos_preservar_recompromisso();

create or replace function public.amigos_configurar_recompromisso(
  p_email text, p_previous jsonb, p_config jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare current_data jsonb;
begin
  if p_email <> 'ericksanttos81@gmail.com' or jsonb_typeof(p_config->'versions') is distinct from 'array' then
    raise exception 'Configuração inválida';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null or coalesce(current_data->'recommitmentConfig', 'null'::jsonb)
    is distinct from coalesce(p_previous, 'null'::jsonb) then
    raise exception 'Configuração alterada; recarregue o painel';
  end if;
  perform pg_catalog.set_config('amigos.recommitment_write', '1', true);
  update public.amigos_usuarios set user_data = jsonb_set(current_data, '{recommitmentConfig}', p_config, true)
    where email = p_email;
  return p_config;
end;
$$;

create or replace function public.amigos_solicitar_recompromisso(
  p_email text, p_generation text, p_previous jsonb, p_records jsonb, p_config jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare current_data jsonb; current_config jsonb;
begin
  select user_data->'recommitmentConfig' into current_config
    from public.amigos_usuarios where email = 'ericksanttos81@gmail.com' for share;
  if current_config is distinct from p_config then raise exception 'Configuração alterada'; end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null or current_data->>'accountGeneration' is distinct from p_generation
    or coalesce(nullif(current_data->'recommitments', 'null'::jsonb), '[]'::jsonb) is distinct from p_previous
    or jsonb_typeof(p_records) is distinct from 'array'
    or jsonb_array_length(p_records) <> jsonb_array_length(p_previous) + 1 then
    raise exception 'Solicitação alterada; atualize a conta';
  end if;
  perform pg_catalog.set_config('amigos.recommitment_write', '1', true);
  update public.amigos_usuarios set user_data = jsonb_set(current_data, '{recommitments}', p_records, true)
    where email = p_email;
  return p_records;
end;
$$;

create or replace function public.amigos_decidir_recompromisso(
  p_email text, p_generation text, p_id text, p_decision text, p_entry jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare current_data jsonb; records jsonb; item jsonb; item_index bigint;
begin
  if p_decision not in ('aprovado', 'rejeitado') then raise exception 'Decisão inválida'; end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null or current_data->>'accountGeneration' is distinct from p_generation then
    raise exception 'Conta alterada';
  end if;
  records := coalesce(nullif(current_data->'recommitments', 'null'::jsonb), '[]'::jsonb);
  select value, ordinality - 1 into item, item_index
    from jsonb_array_elements(records) with ordinality
    where value->>'kind' = 'weekly' and value->>'id' = p_id;
  if item is null then raise exception 'Solicitação não encontrada'; end if;
  if item->>'status' = p_decision then
    return jsonb_build_object('records', records, 'duplicate', true);
  end if;
  if item->>'status' is distinct from 'pendente' then raise exception 'Solicitação já decidida'; end if;
  if p_decision = 'aprovado' then
    if (item->>'amountCents')::bigint is distinct from (p_entry->>'amount_cents')::bigint
      or (item->>'amountCents')::bigint not between 1 and 999999999
      or p_entry->>'purchase_id' is distinct from 'recommitment:' || p_id then
      raise exception 'Valor do recompromisso divergente';
    end if;
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at, purchase_id)
      values ((p_entry->>'id')::uuid, 'entrada', (item->>'amountCents')::integer,
        p_entry->>'description', (p_entry->>'occurred_at')::timestamptz,
        (p_entry->>'created_at')::timestamptz, p_entry->>'purchase_id');
  end if;
  item := item || jsonb_build_object('status', p_decision, 'decidedAt', p_entry->>'created_at');
  records := jsonb_set(records, array[item_index::text], item);
  perform pg_catalog.set_config('amigos.recommitment_write', '1', true);
  update public.amigos_usuarios set user_data = jsonb_set(current_data, '{recommitments}', records, true)
    where email = p_email;
  return jsonb_build_object('records', records, 'duplicate', false);
end;
$$;

revoke all on function public.amigos_configurar_recompromisso(text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.amigos_solicitar_recompromisso(text, text, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.amigos_decidir_recompromisso(text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.amigos_configurar_recompromisso(text, jsonb, jsonb) to service_role;
grant execute on function public.amigos_solicitar_recompromisso(text, text, jsonb, jsonb, jsonb) to service_role;
grant execute on function public.amigos_decidir_recompromisso(text, text, text, text, jsonb) to service_role;
