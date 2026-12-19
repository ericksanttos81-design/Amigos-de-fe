-- Execute depois de supabase-caixa-automatico.sql e dos demais scripts de ciclos, antes de atualizar o servidor.
begin;
insert into public.amigos_configuracoes (setting_name, setting_value)
values ('referral_bonus', '{"enabled":false}'::jsonb)
on conflict (setting_name) do nothing;

create or replace function public.amigos_configurar_bonus_indicacao(p_enabled boolean)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
begin
  if p_enabled is null then raise exception 'Configuração inválida'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  insert into public.amigos_configuracoes (setting_name, setting_value, updated_at)
  values ('referral_bonus', jsonb_build_object('enabled', p_enabled), now())
  on conflict (setting_name) do update
    set setting_value = excluded.setting_value, updated_at = excluded.updated_at;
  return jsonb_build_object('enabled', p_enabled);
end;
$$;

-- Uma posição gratuita não altera o plano da última compra necessária para desbloqueio.
create or replace function public.amigos_aprovar_compra_desbloquear(
  p_email text, p_purchase_id text, p_previous_status text, p_previous_balance jsonb,
  p_new_balance jsonb, p_approved_at bigint, p_entry jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  current_data jsonb;
  purchase jsonb;
  block jsonb;
  block_result jsonb;
  previous_plan jsonb;
  clear_next_cycle boolean := false;
begin
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  select value into purchase
  from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb))
  where value->>'id' = p_purchase_id;
  block := current_data->'state'->'manualCycleBlock';
  if current_data->'state'->'needsNextCycle' = 'true'::jsonb then
    select value into previous_plan
    from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) with ordinality as purchases(value, ordinal)
    where value->>'id' <> p_purchase_id and value->>'status' = 'aprovado'
      and value->>'source' is distinct from 'referral_bonus'
      and (value->>'unitValue')::integer in (5, 10) and (value->>'quantity')::integer between 1 and 3
    order by coalesce((value->>'approvedAt')::bigint, 0) desc, ordinal limit 1;
    clear_next_cycle := (purchase->>'unitValue')::integer = coalesce((previous_plan->>'unitValue')::integer, 5)
      and (purchase->>'quantity')::integer = coalesce((previous_plan->>'quantity')::integer, 1);
  end if;
  perform public.amigos_aprovar_compra_sem_credito(
    p_email, p_purchase_id, p_previous_status, p_previous_balance, p_new_balance, p_approved_at, p_entry
  );
  if clear_next_cycle then
    update public.amigos_usuarios
    set user_data = jsonb_set(user_data, '{state,needsNextCycle}', 'false'::jsonb)
    where email = p_email;
  end if;
  if block->'active' = 'true'::jsonb
     and (block->>'unitValue')::integer = (purchase->>'unitValue')::integer
     and (block->>'quantity')::integer = (purchase->>'quantity')::integer
     and (block->>'amount')::bigint = (purchase->>'unitValue')::bigint * (purchase->>'quantity')::bigint then
    block_result := public.amigos_atualizar_bloqueio_ciclo(
      p_email, jsonb_build_object('id', block->>'id', 'active', false)
    );
    block := block_result->'block';
  end if;
  return jsonb_build_object('block', block, 'clearNextCycle', clear_next_cycle);
end;
$$;

create or replace function public.amigos_aprovar_compra_com_indicacao(
  p_email text, p_purchase_id text, p_previous_status text, p_previous_balance jsonb,
  p_new_balance jsonb, p_approved_at bigint, p_entry jsonb, p_bonus_id uuid
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  current_data jsonb;
  referrer_data jsonb;
  purchase jsonb;
  purchase_index bigint;
  referrer_email text;
  referred_user_id text;
  enabled jsonb;
  first_activation boolean;
  result jsonb;
  bonus jsonb := null;
  latest bigint;
  bonus_time bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  select setting_value->'enabled' into enabled
    from public.amigos_configuracoes where setting_name = 'referral_bonus' for update;
  if jsonb_typeof(enabled) is distinct from 'boolean' then
    raise exception 'Configuração do bônus de indicação ausente ou inválida';
  end if;
  select user_data into current_data from public.amigos_usuarios where email = p_email for update;
  if current_data is null then raise exception 'Usuário da compra não encontrado'; end if;
  select item, ordinality - 1 into purchase, purchase_index
    from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb))
      with ordinality as purchases(item, ordinality)
    where item->>'id' = p_purchase_id;
  if purchase is null or purchase->>'source' = 'referral_bonus' or p_bonus_id is null then
    raise exception 'Compra de indicação inválida';
  end if;
  referrer_email := current_data->>'referredBy';
  referred_user_id := coalesce(nullif(btrim(current_data->>'accountGeneration'), ''), p_email);
  first_activation := coalesce(referrer_email, '') <> ''
    and purchase->'everApproved' is distinct from 'true'::jsonb
    and purchase->'referralFirstActivation' is distinct from 'true'::jsonb
    and not exists (select 1 from public.amigos_caixa where purchase_id = p_purchase_id)
    and not exists (
      select 1 from jsonb_array_elements(coalesce(current_data->'state'->'positionPurchases', '[]'::jsonb)) item
      where item->>'id' <> p_purchase_id and item->>'source' is distinct from 'referral_bonus'
        and (item->>'status' = 'aprovado' or item->'everApproved' = 'true'::jsonb
          or item->'referralFirstActivation' = 'true'::jsonb
          or exists (select 1 from public.amigos_caixa where purchase_id = item->>'id'))
    );
  result := public.amigos_aprovar_compra_desbloquear(
    p_email, p_purchase_id, p_previous_status, p_previous_balance, p_new_balance, p_approved_at, p_entry
  );
  if first_activation then
    update public.amigos_usuarios
      set user_data = jsonb_set(user_data,
        array['state', 'positionPurchases', purchase_index::text, 'referralFirstActivation'], 'true'::jsonb, true)
      where email = p_email;
    if enabled = 'true'::jsonb and referrer_email <> p_email then
      select user_data into referrer_data from public.amigos_usuarios where email = referrer_email for update;
      if referrer_data is not null and exists (
        select 1 from jsonb_array_elements(coalesce(referrer_data->'state'->'positionPurchases', '[]'::jsonb)) item
        where item->>'source' is distinct from 'referral_bonus'
          and item->>'status' = 'aprovado'
          and (case when jsonb_typeof(item->'unitValue') = 'number' then (item->>'unitValue')::numeric end) in (5, 10)
          and (case when jsonb_typeof(item->'quantity') = 'number' then (item->>'quantity')::numeric end) in (1, 2, 3)
      ) and not exists (
        select 1 from jsonb_array_elements(coalesce(referrer_data->'state'->'positionPurchases', '[]'::jsonb)) item
        where item->>'source' = 'referral_bonus' and item->>'referredUserId' = referred_user_id
      ) then
        select coalesce(max(value), 0) into latest from (
          select coalesce((item->>'approvedAt')::bigint, 0) as value
          from public.amigos_usuarios u
          cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
          where item->>'status' = 'aprovado'
          union all
          select coalesce((item->>'approvedAt')::bigint, 0)
          from public.amigos_usuarios u
          cross join lateral jsonb_array_elements(coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)) item
        ) times;
        bonus_time := greatest(p_approved_at + 1, latest + 1, (extract(epoch from clock_timestamp()) * 1000)::bigint);
        if bonus_time > 9007199254740991 then raise exception 'Ordem da fila inválida'; end if;
        bonus := jsonb_build_object(
          'id', p_bonus_id::text, 'date', (clock_timestamp() at time zone 'America/Sao_Paulo')::date::text,
          'unitValue', 5, 'quantity', 1, 'status', 'aprovado', 'balanceCredited', false,
          'approvedAt', bonus_time, 'source', 'referral_bonus', 'referredUserId', referred_user_id
        );
        update public.amigos_usuarios
          set user_data = jsonb_set(user_data, '{state,positionPurchases}',
            coalesce(user_data->'state'->'positionPurchases', '[]'::jsonb) || jsonb_build_array(bonus), true)
          where email = referrer_email;
      end if;
    end if;
  end if;
  return result || jsonb_build_object('referralHandled', first_activation,
    'referrerEmail', case when bonus is null then null else referrer_email end, 'bonus', bonus);
end;
$$;

create or replace function public.amigos_preservar_bonus_indicacao()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  previous_item jsonb;
  next_item jsonb;
begin
  if current_setting('amigos.test_reset', true) = '1' then return new; end if;
  for previous_item in
    select item from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->'referralFirstActivation' = 'true'::jsonb or item->'everApproved' = 'true'::jsonb
      or item->>'source' = 'referral_bonus'
  loop
    select item into next_item
    from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb)) item
    where item->>'id' = previous_item->>'id';
    if next_item is null
      or (previous_item->'referralFirstActivation' = 'true'::jsonb
        and next_item->'referralFirstActivation' is distinct from 'true'::jsonb)
      or (previous_item->'everApproved' = 'true'::jsonb
        and next_item->'everApproved' is distinct from 'true'::jsonb)
      or (previous_item->>'source' = 'referral_bonus' and (
        next_item->>'source' is distinct from 'referral_bonus'
        or next_item->>'status' is distinct from 'aprovado'
        or next_item->'unitValue' is distinct from previous_item->'unitValue'
        or next_item->'quantity' is distinct from previous_item->'quantity'
        or next_item->'approvedAt' is distinct from previous_item->'approvedAt'
        or next_item->'balanceCredited' is distinct from 'false'::jsonb
        or next_item->'referredUserId' is distinct from previous_item->'referredUserId'
      )) then
      raise exception 'Não é permitido sobrescrever o histórico de bônus de indicação';
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists amigos_preservar_bonus_indicacao on public.amigos_usuarios;
create trigger amigos_preservar_bonus_indicacao before update on public.amigos_usuarios
for each row execute function public.amigos_preservar_bonus_indicacao();

revoke all on function public.amigos_configurar_bonus_indicacao(boolean) from public, anon, authenticated;
grant execute on function public.amigos_configurar_bonus_indicacao(boolean) to service_role;
revoke all on function public.amigos_aprovar_compra_com_indicacao(text, text, text, jsonb, jsonb, bigint, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.amigos_aprovar_compra_com_indicacao(text, text, text, jsonb, jsonb, bigint, jsonb, uuid) to service_role;
revoke all on function public.amigos_preservar_bonus_indicacao() from public, anon, authenticated;
commit;
