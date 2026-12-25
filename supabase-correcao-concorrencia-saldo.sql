-- PROPOSTA PARA HOMOLOGACAO. NAO EXECUTAR EM PRODUCAO NESTA ETAPA.
-- O backend atual salva varios usuarios a partir de uma copia em memoria e
-- nao atualiza a revisao apos cada gravacao. Ativar este arquivo antes de
-- adaptar o backend causara conflitos e interrompera operacoes existentes.
--
-- O inventario abaixo consulta o banco em que este arquivo for executado.
-- Resultados indicam candidatos, nao provam que uma funcao cause duplicacao.
-- A definicao efetivamente instalada pode diferir dos arquivos locais.
select n.nspname as esquema, c.relname as tabela, t.tgname as gatilho,
  t.tgenabled as habilitacao, p.oid::regprocedure::text as funcao,
  pg_catalog.pg_get_triggerdef(t.oid) as definicao
from pg_catalog.pg_trigger t
join pg_catalog.pg_class c on c.oid = t.tgrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
join pg_catalog.pg_proc p on p.oid = t.tgfoid
where n.nspname = 'public'
  and c.relname in ('amigos_usuarios', 'amigos_caixa')
  and not t.tgisinternal
order by c.relname, t.tgname;

select p.oid::regprocedure::text as funcao,
  p.prosrc ~* '(balance|saldo)' as menciona_saldo,
  p.prosrc ~* '(cycleApprovals|cycleReentries|stage3Approved)' as menciona_ciclo,
  p.prosrc ~* '(amigos_caixa|amount_cents)' as menciona_caixa,
  p.prosrc ~* '(retroalimentacao|5050)' as menciona_retroalimentacao
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prokind = 'f'
  and p.proname like 'amigos%'
  and p.prosrc ~* '(balance|saldo|cycleApprovals|cycleReentries|stage3Approved|amigos_caixa|amount_cents|retroalimentacao|5050)'
order by 1;

-- A partir daqui ha escrita de DDL. Executar somente em banco de teste,
-- com backup e servidores parados, depois de revisar todas as integracoes.
--
-- A revisao abaixo protege o documento inteiro contra gravacao de copia
-- antiga, inclusive quando o saldo voltou ao valor anterior (ABA). A primeira
-- atualizacao de um registro sem revisao gera o token; nao ha backfill de
-- usuarios. Toda atualizacao posterior troca o token. O backend futuro precisa
-- recarregar e reaplicar operacoes apos conflito, e nao enviar novamente um
-- saldo absoluto antigo. Servidores devem ser reiniciados com dados atuais:
-- copias anteriores a instalacao tambem nao possuem token.
-- A revisao nao impede uma funcao que monta um saldo absoluto antigo sobre
-- o documento atual diretamente no banco. Esses caminhos devem ser auditados
-- e substituidos ou protegidos por comparacao transacional.
--
-- A RPC e um PRIMITIVO: seu identificador tem de ser estavel para a mesma
-- operacao de negocio. IDs diferentes nao impedem creditos duplicados.
-- Ela nao verifica aprovacao, disponibilidade de caixa, fatura ou fila e nao
-- registra lancamento no caixa. O backend nao deve chama-la isoladamente para
-- uma operacao financeira: uma futura funcao de dominio no banco deve fazer
-- validacao, movimento de fila, caixa e esta chamada na MESMA transacao.
-- service_role podera chamar esta RPC generica; restringir seu uso na
-- integracao e proteger a chave. Operacoes do mesmo negocio precisam usar o
-- mesmo ID persistido. A funcao de dominio deve respeitar a ordem de locks
-- dos fluxos legados e tratar deadlock/serializacao com repeticao segura.
-- A RPC nao desativa nem substitui gatilhos ou funcoes legadas. Revisar esses
-- caminhos, inclusive R$ 10 e saques, antes de qualquer ativacao.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
lock table public.amigos_usuarios in share row exclusive mode;

do $validation$
begin
  if to_regclass('public.amigos_saldo_operacoes_v1') is not null
    or to_regprocedure('public.amigos_saldo_revisao_v1()') is not null
    or to_regprocedure('public.amigos_saldo_aplicar_delta_v1(text,uuid,uuid,bigint)') is not null
    or exists (
      select 1 from pg_catalog.pg_trigger
      where tgrelid = 'public.amigos_usuarios'::regclass
        and tgname = 'zzzz_amigos_saldo_revisao_v1' and not tgisinternal
    ) then
    raise exception 'Objetos da proposta ja existem; revise antes de continuar';
  end if;
  if exists (
    select 1 from public.amigos_usuarios
    where jsonb_typeof(user_data) is distinct from 'object'
      or user_data ? '__amigos_revisao_v1'
  ) then
    raise exception 'Documento invalido ou chave de revisao ja utilizada';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.amigos_usuarios'::regclass
      and not tgisinternal and tgenabled in ('O', 'A')
      and (tgtype::integer & 2) <> 0 and (tgtype::integer & 16) <> 0
      and tgname >= 'zzzz_amigos_saldo_revisao_v1'
  ) then
    raise exception 'Revise a ordem dos gatilhos BEFORE UPDATE antes de instalar';
  end if;
end;
$validation$;

create table public.amigos_saldo_operacoes_v1 (
  operacao_id uuid primary key,
  email text not null,
  geracao uuid not null,
  delta_centavos bigint not null check (delta_centavos <> 0),
  saldo_anterior_centavos bigint not null,
  saldo_resultante_centavos bigint not null,
  criada_em timestamptz not null default clock_timestamp()
);

alter table public.amigos_saldo_operacoes_v1 enable row level security;
revoke all on table public.amigos_saldo_operacoes_v1 from public, anon, authenticated, service_role;

do $permissions$
declare
  papel text;
  privilegio text;
begin
  foreach papel in array array['anon', 'authenticated', 'service_role'] loop
    foreach privilegio in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
      if pg_catalog.has_table_privilege(papel, 'public.amigos_saldo_operacoes_v1', privilegio) then
        raise exception 'Papel % possui permissao % direta no registro de operacoes', papel, privilegio;
      end if;
    end loop;
  end loop;
end;
$permissions$;

create function public.amigos_saldo_revisao_v1()
returns trigger language plpgsql security invoker set search_path = ''
as $function$
begin
  if jsonb_typeof(old.user_data) is distinct from 'object'
    or jsonb_typeof(new.user_data) is distinct from 'object' then
    raise exception 'Documento de usuario invalido' using errcode = 'P0001';
  end if;
  if old.user_data->'__amigos_revisao_v1' is distinct from
      new.user_data->'__amigos_revisao_v1' then
    raise exception 'Conta desatualizada; recarregue antes de gravar' using errcode = '40001';
  end if;
  if old.user_data ? '__amigos_revisao_v1'
    and (jsonb_typeof(old.user_data->'__amigos_revisao_v1') is distinct from 'string'
      or coalesce(old.user_data->>'__amigos_revisao_v1', '') !~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
    raise exception 'Revisao da conta invalida' using errcode = 'P0001';
  end if;
  new.user_data := jsonb_set(new.user_data, '{__amigos_revisao_v1}',
    to_jsonb(pg_catalog.gen_random_uuid()::text), true);
  return new;
end;
$function$;

revoke all on function public.amigos_saldo_revisao_v1() from public, anon, authenticated, service_role;
create trigger zzzz_amigos_saldo_revisao_v1
  before update on public.amigos_usuarios
  for each row execute function public.amigos_saldo_revisao_v1();

create function public.amigos_saldo_aplicar_delta_v1(
  p_email text, p_geracao uuid, p_operacao_id uuid, p_delta_centavos bigint
)
returns jsonb language plpgsql security definer set search_path = ''
as $function$
declare
  data_atual jsonb;
  data_esperada jsonb;
  data_salva jsonb;
  saldo numeric;
  anterior bigint;
  resultante numeric;
  operacao public.amigos_saldo_operacoes_v1%rowtype;
  inserida boolean;
begin
  if p_email is null or p_email = '' or p_email <> lower(btrim(p_email))
    or p_geracao is null or p_operacao_id is null or p_delta_centavos is null
    or p_delta_centavos = 0
    or p_delta_centavos not between -9007199254740991 and 9007199254740991 then
    raise exception 'Dados da operacao de saldo invalidos' using errcode = '22023';
  end if;

  select user_data into data_atual from public.amigos_usuarios
    where email = p_email for update;
  if not found or jsonb_typeof(data_atual) is distinct from 'object'
    or data_atual->>'accountGeneration' is distinct from p_geracao::text then
    raise exception 'Conta ausente ou geracao alterada' using errcode = 'P0001';
  end if;
  if jsonb_typeof(data_atual->'state'->'balance') is distinct from 'number' then
    raise exception 'Saldo invalido' using errcode = 'P0001';
  end if;
  saldo := (data_atual->'state'->>'balance')::numeric;
  if saldo < 0 or saldo * 100 <> trunc(saldo * 100)
    or saldo * 100 > 9007199254740991 then
    raise exception 'Saldo invalido' using errcode = 'P0001';
  end if;
  anterior := (saldo * 100)::bigint;

  select * into operacao from public.amigos_saldo_operacoes_v1
    where operacao_id = p_operacao_id;
  if found then
    if operacao.email is distinct from p_email or operacao.geracao is distinct from p_geracao
      or operacao.delta_centavos is distinct from p_delta_centavos then
      raise exception 'Identificador de operacao reutilizado' using errcode = '22023';
    end if;
    return jsonb_build_object('duplicate', true, 'balanceCents', anterior::text,
      'appliedBalanceCents', operacao.saldo_resultante_centavos::text,
      'revision', data_atual->'__amigos_revisao_v1');
  end if;

  resultante := anterior::numeric + p_delta_centavos::numeric;
  if resultante < 0 or resultante > 9007199254740991 then
    raise exception 'Saldo resultante invalido ou insuficiente' using errcode = '22003';
  end if;
  insert into public.amigos_saldo_operacoes_v1
    (operacao_id, email, geracao, delta_centavos, saldo_anterior_centavos, saldo_resultante_centavos)
  values (p_operacao_id, p_email, p_geracao, p_delta_centavos, anterior, resultante::bigint)
  on conflict (operacao_id) do nothing
  returning true into inserida;
  if not coalesce(inserida, false) then
    select * into strict operacao from public.amigos_saldo_operacoes_v1
      where operacao_id = p_operacao_id;
    if operacao.email is distinct from p_email or operacao.geracao is distinct from p_geracao
      or operacao.delta_centavos is distinct from p_delta_centavos then
      raise exception 'Identificador de operacao reutilizado' using errcode = '22023';
    end if;
    return jsonb_build_object('duplicate', true, 'balanceCents', anterior::text,
      'appliedBalanceCents', operacao.saldo_resultante_centavos::text,
      'revision', data_atual->'__amigos_revisao_v1');
  end if;

  data_esperada := jsonb_set(data_atual, '{state,balance}', to_jsonb(resultante / 100), false);
  update public.amigos_usuarios set user_data = data_esperada where email = p_email;
  select user_data into strict data_salva from public.amigos_usuarios where email = p_email;
  if (data_salva - '__amigos_revisao_v1') is distinct from
      (data_esperada - '__amigos_revisao_v1')
    or jsonb_typeof(data_salva->'__amigos_revisao_v1') is distinct from 'string'
    or data_salva->'__amigos_revisao_v1' is not distinct from data_atual->'__amigos_revisao_v1' then
    raise exception 'Gatilho alterou o resultado da operacao de saldo' using errcode = 'P0001';
  end if;
  return jsonb_build_object('duplicate', false, 'balanceCents', resultante::bigint::text,
    'appliedBalanceCents', resultante::bigint::text,
    'revision', data_salva->'__amigos_revisao_v1');
end;
$function$;

revoke all on function public.amigos_saldo_aplicar_delta_v1(text, uuid, uuid, bigint)
  from public, anon, authenticated, service_role;
grant execute on function public.amigos_saldo_aplicar_delta_v1(text, uuid, uuid, bigint)
  to service_role;
do $permissions$
begin
  if pg_catalog.has_function_privilege('anon', 'public.amigos_saldo_aplicar_delta_v1(text,uuid,uuid,bigint)', 'EXECUTE')
    or pg_catalog.has_function_privilege('authenticated', 'public.amigos_saldo_aplicar_delta_v1(text,uuid,uuid,bigint)', 'EXECUTE')
    or not pg_catalog.has_function_privilege('service_role', 'public.amigos_saldo_aplicar_delta_v1(text,uuid,uuid,bigint)', 'EXECUTE') then
    raise exception 'Permissoes da RPC de saldo invalidas';
  end if;
end;
$permissions$;
notify pgrst, 'reload schema';
commit;
