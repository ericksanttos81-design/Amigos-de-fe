-- Somente em banco de teste vazio, apos a migracao da limpeza.
begin;
create function public.amigos_teste_alterar_saldo()
returns trigger language plpgsql as $$
begin
  if current_setting('amigos.teste_alterar_saldo', true) = '1' then
    new.user_data := jsonb_set(new.user_data, '{state,balance}', '999'::jsonb);
  end if;
  return new;
end;
$$;
create trigger amigos_teste_alterar_saldo before update on public.amigos_usuarios
for each row execute function public.amigos_teste_alterar_saldo();
do $test$
declare
  snapshot jsonb;
  before_data jsonb;
  result jsonb;
  original_plan jsonb;
  cutoff bigint := 1735689600000;
begin
  if exists (select 1 from public.amigos_usuarios) then raise exception 'Exige banco isolado vazio'; end if;
  if has_function_privilege('anon', 'public.amigos_limpar_historico_compras(text,text,jsonb,bigint)', 'execute')
    or not has_function_privilege('service_role', 'public.amigos_limpar_historico_compras(text,text,jsonb,bigint)', 'execute') then
    raise exception 'Permissoes incorretas';
  end if;
  insert into public.amigos_usuarios(email, name, user_data)
  values ('teste@example.test', 'Teste', '{
    "accountGeneration":"geracao",
    "deletedPurchaseHistoryIds":["anterior"],
    "state":{"balance":42,"positionPurchases":[
      {"id":"aprovada","status":"aprovado","date":"2020-01-01","unitValue":5,"quantity":1},
      {"id":"recusada","status":"rejeitado","date":"2020-01-01","unitValue":10,"quantity":2},
      {"id":"pendente","status":"pendente","date":"2020-01-01","unitValue":5,"quantity":1},
      {"id":"recente","status":"aprovado","date":"2025-01-01","unitValue":5,"quantity":1},
      {"id":"aprovacao-recente","status":"aprovado","date":"2020-01-01","approvedAt":1735689600000,"unitValue":5,"quantity":1},
      {"id":"bonus","status":"aprovado","date":"2020-01-01","unitValue":5,"quantity":1,"source":"referral_bonus"},
      {"id":"invalida","status":"rejeitado","date":"2020-02-31","unitValue":5,"quantity":1},
      {"id":"sem-status","date":"2020-01-01","unitValue":5,"quantity":1},
      {"id":"duplicada","status":"aprovado","date":"2020-01-01","unitValue":5,"quantity":1},
      {"id":"duplicada","status":"aprovado","date":"2020-01-01","unitValue":5,"quantity":1},
      {"id":"alterada","status":"aprovado","date":"2020-01-01","unitValue":5,"quantity":1}
    ]}}
  '::jsonb);
  select user_data->'state'->'positionPurchases' into snapshot from public.amigos_usuarios where email = 'teste@example.test';
  execute 'set local role service_role';
  original_plan := public.amigos_reservar_lote_historico_compras('30:123', cutoff,
    jsonb_build_array(jsonb_build_object('email', 'teste@example.test', 'generation', 'geracao', 'candidates', snapshot)));
  result := public.amigos_reservar_lote_historico_compras('30:123', cutoff + 100, '[]'::jsonb);
  execute 'reset role';
  if result is distinct from original_plan then raise exception 'Lote repetido nao e idempotente'; end if;
  update public.amigos_usuarios set user_data =
    jsonb_set(user_data, '{state,positionPurchases,10,status}', '"pendente"'::jsonb)
    where email = 'teste@example.test';
  select user_data into before_data from public.amigos_usuarios where email = 'teste@example.test';
  execute 'set local role service_role';
  result := public.amigos_limpar_historico_compras('teste@example.test', 'geracao', snapshot, cutoff);
  execute 'reset role';
  if result->'hiddenIds' is distinct from '["aprovada","recusada"]'::jsonb
    or result->'deletedIds' is distinct from '["anterior","aprovada","recusada"]'::jsonb
    or (select user_data - 'deletedPurchaseHistoryIds' from public.amigos_usuarios where email = 'teste@example.test')
      is distinct from before_data - 'deletedPurchaseHistoryIds' then
    raise exception 'Limpeza alterou dados ou selecionou registros incorretos: %', result;
  end if;
  result := public.amigos_limpar_historico_compras('teste@example.test', 'geracao', snapshot, cutoff);
  if result->'hiddenIds' is distinct from '[]'::jsonb then raise exception 'Repeticao nao idempotente'; end if;
  result := public.amigos_limpar_historico_compras('teste@example.test', 'outra-geracao', snapshot, cutoff);
  if result->'busy' is distinct from 'true'::jsonb then raise exception 'Geracao incorreta aceita'; end if;

  insert into public.amigos_usuarios(email, name, user_data)
  values ('falha@example.test', 'Falha', '{"accountGeneration":"g","state":{"balance":12,
    "positionPurchases":[{"id":"p","status":"aprovado","date":"2020-01-01","unitValue":5,"quantity":1}]}}'::jsonb);
  select user_data into before_data from public.amigos_usuarios where email = 'falha@example.test';
  perform set_config('amigos.teste_alterar_saldo', '1', true);
  begin
    perform public.amigos_limpar_historico_compras('falha@example.test', 'g',
      before_data->'state'->'positionPurchases', cutoff);
    raise exception 'Alteracao indevida foi aceita';
  exception when raise_exception then
    if sqlerrm <> 'A limpeza alteraria outros dados da conta' then raise; end if;
  end;
  perform set_config('amigos.teste_alterar_saldo', '0', true);
  if (select user_data from public.amigos_usuarios where email = 'falha@example.test') is distinct from before_data then
    raise exception 'Falha deixou dados parciais';
  end if;
end;
$test$;
rollback;
