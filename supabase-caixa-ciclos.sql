-- Execute após os scripts existentes de Caixa, aprovação de ciclos e recompras.
alter table public.amigos_caixa alter column amount_cents type bigint;
alter table public.amigos_caixa drop constraint if exists amigos_caixa_amount_cents_check;
alter table public.amigos_caixa add constraint amigos_caixa_amount_cents_check
  check (amount_cents between 1 and 9007199254740991);

create table if not exists public.amigos_caixa_configuracao (
  id boolean primary key default true check (id),
  automatico boolean not null default false
);
insert into public.amigos_caixa_configuracao (id, automatico)
values (true, false) on conflict (id) do nothing;
alter table public.amigos_caixa_configuracao enable row level security;
revoke all on table public.amigos_caixa_configuracao from public, anon, authenticated;
grant select, update on table public.amigos_caixa_configuracao to service_role;

create or replace function public.amigos_caixa_resumo()
returns jsonb language sql security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'totalEntriesCents', coalesce(sum(amount_cents) filter (where type = 'entrada'), 0)::text,
    'totalExitsCents', coalesce(sum(amount_cents) filter (where type = 'saida'), 0)::text
  ) from public.amigos_caixa;
$$;

create or replace function public.amigos_caixa_registrar_ciclos()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  purchase jsonb;
  previous_purchase jsonb;
  entry jsonb;
  previous_entry jsonb;
  source jsonb;
  approval jsonb;
  old_approvals jsonb;
  amount bigint;
  description text;
  happened_at timestamptz := clock_timestamp();
begin
  for purchase in
    select value from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb))
  loop
    select value into previous_purchase
    from jsonb_array_elements(coalesce(old.user_data->'state'->'positionPurchases', '[]'::jsonb))
    where value->>'id' = purchase->>'id';
    if previous_purchase is null then continue; end if;
    old_approvals := coalesce(previous_purchase->'cycleApprovals', '[]'::jsonb);
    for approval in select value from jsonb_array_elements(coalesce(purchase->'cycleApprovals', '[]'::jsonb))
    loop
      if old_approvals @> jsonb_build_array(approval) then continue; end if;
      amount := (purchase->>'unitValue')::bigint * (purchase->>'quantity')::bigint * 100;
      description := left(case when current_setting('amigos.cash_automatic', true) = '1' then 'Automático — ' else '' end ||
        'Etapa 1 — ' || coalesce(nullif(new.name, ''), 'Usuário') || ' (' || new.email || ')', 300);
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
      values (pg_catalog.gen_random_uuid(), 'saida', amount, description, happened_at, happened_at);
    end loop;
  end loop;

  for entry in
    select value from jsonb_array_elements(coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb))
  loop
    select value into previous_entry
    from jsonb_array_elements(coalesce(old.user_data->'state'->'cycleReentries', '[]'::jsonb))
    where value->>'id' = entry->>'id';
    if previous_entry is null then continue; end if;
    if previous_entry->'cycleApproved' = 'false'::jsonb and entry->'cycleApproved' = 'true'::jsonb then
      amount := (entry->>'unitValue')::bigint * coalesce((entry->>'quantity')::bigint, 1) * 100;
      description := left(case when current_setting('amigos.cash_automatic', true) = '1' then 'Automático — ' else '' end ||
        'Etapa 1 — ' || coalesce(nullif(new.name, ''), 'Usuário') || ' (' || new.email || ')', 300);
      insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
      values (pg_catalog.gen_random_uuid(), 'saida', amount, description, happened_at, happened_at);
    end if;
    if previous_entry->'stage3Approved' = 'true'::jsonb
       or entry->'stage3Approved' is distinct from 'true'::jsonb then continue; end if;
    if entry->>'sourceType' = 'purchase' then
      select value into source
      from jsonb_array_elements(coalesce(new.user_data->'state'->'positionPurchases', '[]'::jsonb))
      where value->>'id' = entry->>'sourceId';
    elsif entry->>'sourceType' = 'reentry' then
      select value into source
      from jsonb_array_elements(coalesce(new.user_data->'state'->'cycleReentries', '[]'::jsonb))
      where value->>'id' = entry->>'sourceId';
    else
      raise exception 'Origem da etapa 3 inválida';
    end if;
    if source is null then raise exception 'Origem da etapa 3 não encontrada'; end if;
    amount := (source->>'unitValue')::bigint *
      coalesce((source->>'quantity')::bigint, 1) * 2 * 100;
    description := left(case when current_setting('amigos.cash_automatic', true) = '1' then 'Automático — ' else '' end ||
      'Etapa 3 — ' || coalesce(nullif(new.name, ''), 'Usuário') || ' (' || new.email || ')', 300);
    insert into public.amigos_caixa (id, type, amount_cents, description, occurred_at, created_at)
    values (pg_catalog.gen_random_uuid(), 'saida', amount, description, happened_at, happened_at);
  end loop;
  return new;
end;
$$;

drop trigger if exists amigos_caixa_registrar_ciclos on public.amigos_usuarios;
create trigger amigos_caixa_registrar_ciclos after update on public.amigos_usuarios
for each row execute function public.amigos_caixa_registrar_ciclos();

revoke all on function public.amigos_caixa_resumo() from public, anon, authenticated;
revoke all on function public.amigos_caixa_registrar_ciclos() from public, anon, authenticated;
grant execute on function public.amigos_caixa_resumo() to service_role;
