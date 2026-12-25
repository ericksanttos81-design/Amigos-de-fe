-- RASCUNHO INCOMPLETO: NAO EXECUTAR EM PRODUCAO.
-- NAO IMPLEMENTA TRANSICOES OU PAGAMENTOS. AS RPCs ABAIXO SEMPRE FALHAM.
-- A parte transacional exige opt-in para teste e termina em ROLLBACK.
-- Mesmo para teste, use banco isolado; nao execute fragmentos em producao.
-- Nao substitui backup, migracao de dados, backend ou revisao dos gatilhos.
--
-- CONCILIACAO ATUALIZADA EM 2026-12-24, INFORMADA PELO UTILIZADOR:
-- No SQL Editor do Supabase, a consulta 1 do arquivo
-- diagnostico-reconciliacao-fila5.sql retornou 34 contas e zero estados,
-- compras, reentradas, exclusoes ou bloqueios invalidos nos campos verificados.
-- A consulta 1B retornou zero linhas, dentro dos filtros que ela verifica.
-- A consulta 2 retornou 22 linhas, confirmando a contagem historica da
-- consulta. O assistente nao executou nem verificou diretamente essas leituras.
-- A consulta 1 verifica tipos dos campos selecionados, nao todo o historico.
-- A consulta 2 conta vagas nos filtros historicos de R$ 5 e R$ 10; uma linha
-- nao e necessariamente uma fatura distinta. A contagem nao confirma, por si,
-- o valor, o bloqueio, a origem ou a liquidacao bancaria de cada vinculo.
--
-- ANTES DE PREENCHER OS CORPOS FINAIS, FALTA CONFERIR:
-- * Consulta 2: analisar as 22 linhas por valor, solicitacao, indice e ID
--   do bloqueio, incluindo ativo, inativo, desconhecido e origem duplicada.
--   Nao criar nova cobranca para solicitacao ja aprovada; um bloqueio nao
--   localizado nao deve ser presumido ativo, inativo ou pago.
-- * Consulta 3: confirmar se ha 12 vagas agrupadas de R$ 5 e quantas
--   obrigacoes distintas; conferir indices, quantidade, valor, origem e
--   data de cada grupo, incluindo fontes ausentes ou duplicadas e stage3.
--   Comparar manualRetro, stage3Approved e quantidade da origem com a
--   funcao de reserva efetivamente instalada: 12 vagas bloqueadas nao
--   significam necessariamente 12 reservas financeiras ativas.
-- * Consulta 4: confirmar identidade por ID e data, bloqueio ativo,
--   origem e solicitacoes de Leonildo Remedi e Livaldo Rodrigues, inclusive
--   se stage3Approved = true. Uma lista vazia de solicitacoes vinculadas
--   nao prova que nao exista fatura historica sem vinculo explicito.
-- * Consulta 5: identificar todos os gatilhos instalados e habilitados
--   sobre as tabelas relevantes, especialmente 50/50, caixa, reservas,
--   invalidacao e R$ 10; comparar definicoes e ordem, nao apenas nomes.
-- * Consultas 6 e 7: obter assinaturas, definicoes, hashes, proprietarios e
--   configuracao das funcoes instaladas; identificar ausencias e reconciliar
--   versoes de caixa, 50/50, saldo, reservas, checkout e caminhos de R$ 10.
--   Objetos presentes somente nos rascunhos locais nao devem ser presumidos
--   instalados. Diferenca ou ausencia exige uma decisao tecnica explicita.
-- * Consulta 8: conferir EXECUTE efetivo e herdado; completar a analise de
--   USAGE de schema, RLS, posse, papeis assumiveis e acessos diretos. Essas
--   consultas nao identificam, sozinhas, todos os escritores e jobs ativos.
-- * Com esses resultados, definir e revisar a conciliacao transacional de
--   bloqueios multiplos, obrigacoes agrupadas, creditos pendentes e reservas,
--   incluindo a reserva de R$ 5 por nova vaga. Impedir dupla contagem das
--   reservas historicas e uma segunda saida/50-50 no fluxo de R$ 5, sem
--   desativar protecoes ou mudar o comportamento de R$ 10.
-- Antes de qualquer ativacao: backup, migracao revisada, integracao do
-- backend/telas e testes em copia isolada, incluindo concorrencia real,
-- idempotencia, rollback, insuficiencia de caixa e casos historicos.
-- Consultas com nomes, emails e IDs contem dados pessoais; partilhar apenas
-- o minimo necessario e preferir resultados agregados ou anonimizados.
--
-- INVENTARIO SOMENTE DE LEITURA: os resultados refletem o banco consultado,
-- nao provam que uma versao seja compativel com esta proposta.
select n.nspname as esquema, c.relname as tabela, t.tgname as gatilho,
  t.tgenabled as habilitacao, p.oid::regprocedure::text as funcao,
  pg_catalog.pg_get_triggerdef(t.oid) as definicao_gatilho,
  pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) as hash_funcao,
  pg_catalog.pg_get_functiondef(p.oid) as definicao_funcao
from pg_catalog.pg_trigger t
join pg_catalog.pg_class c on c.oid = t.tgrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
join pg_catalog.pg_proc p on p.oid = t.tgfoid
where n.nspname = 'public' and c.relname in ('amigos_usuarios', 'amigos_caixa')
  and not t.tgisinternal
order by c.relname, t.tgname;

select p.oid::regprocedure::text as funcao,
  pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) as hash_funcao,
  pg_catalog.pg_get_functiondef(p.oid) as definicao
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prokind = 'f'
  and p.proname in (
    'amigos_fila5_invalidar_importacao', 'amigos_saldo_aplicar_delta_v1',
    'amigos_retro_manual_reserva_total', 'amigos_aprovar_compra_sem_credito',
    'amigos_aprovar_compra_desbloquear', 'amigos_aprovar_compra_com_indicacao',
    'amigos_aprovar_fila_inicial_manual', 'amigos_aprovar_retro_manual',
    'amigos_caixa_automatico_passo', 'amigos_caixa_separado_passo',
    'amigos_caixa_dez_passo_v2', 'amigos_etapa3_consolidada_automatica'
  )
order by 1;

-- MODELO TRANSACIONAL, somente para banco isolado de homologacao.
-- Para ensaiar, a sessao de teste deve configurar explicitamente
-- amigos.fila5_rascunho_teste = 'SIM' antes de executar o arquivo.
-- A ausencia do opt-in aborta antes de qualquer DDL.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
do $gate$
begin
  if pg_catalog.current_setting('amigos.fila5_rascunho_teste', true) is distinct from 'SIM' then
    raise exception 'Rascunho bloqueado: use somente banco isolado de teste';
  end if;
  if to_regclass('public.amigos_usuarios') is null
    or to_regclass('public.amigos_caixa') is null
    or to_regclass('public.amigos_caixa_configuracao') is null
    or to_regclass('public.amigos_fila5_importacao') is null
    or to_regclass('public.amigos_fila5_vagas') is null
    or to_regclass('public.amigos_fila5_obrigacoes') is null
    or to_regclass('public.amigos_saldo_operacoes_v1') is null
    or to_regprocedure('public.amigos_fila5_invalidar_importacao()') is null
    or to_regprocedure('public.amigos_saldo_aplicar_delta_v1(text,uuid,uuid,bigint)') is null then
    raise exception 'Preparacao de fila, saldo ou caixa ausente; nao ha alteracao';
  end if;
end;
$gate$;
lock table public.amigos_usuarios in share row exclusive mode;

-- Apenas funcoes privilegiadas futuras poderiam criar este contexto.
-- Nao usar current_setting controlavel pelo cliente como autorizacao.
create table public.amigos_fila5_contexto_rascunho (
  processo integer not null,
  transacao bigint not null,
  operacao_id uuid not null,
  primary key (processo, transacao)
);

-- Chave de negocio deve ser derivada e validada pelo banco, incluindo ciclo
-- e identidade da vaga/fatura. Um UUID novo a cada tentativa nao e suficiente.
create table public.amigos_fila5_operacoes_rascunho (
  operacao_id uuid primary key,
  chave_negocio text not null unique check (btrim(chave_negocio) <> ''),
  tipo text not null check (tipo in ('compra', 'inicial', 'bloqueio', 'fatura')),
  requisicao jsonb not null check (jsonb_typeof(requisicao) = 'object'),
  resultado jsonb,
  saldo_operacao_id uuid unique references public.amigos_saldo_operacoes_v1(operacao_id)
    deferrable initially deferred,
  caixa_id uuid unique references public.amigos_caixa(id) deferrable initially deferred,
  criada_em timestamptz not null default clock_timestamp()
);

-- Uma operacao pode movimentar mais de uma vaga, como no bloqueio agrupado.
create table public.amigos_fila5_movimentos_rascunho (
  operacao_id uuid not null references public.amigos_fila5_operacoes_rascunho(operacao_id),
  email text not null,
  origem_tipo text not null,
  origem_id text not null,
  origem_indice integer not null check (origem_indice >= 0),
  fila_anterior text check (fila_anterior in ('inicial', 'retroalimentacao')),
  fila_nova text check (fila_nova in ('inicial', 'retroalimentacao')),
  primary key (operacao_id, email, origem_tipo, origem_id, origem_indice)
);

alter table public.amigos_fila5_contexto_rascunho enable row level security;
alter table public.amigos_fila5_operacoes_rascunho enable row level security;
alter table public.amigos_fila5_movimentos_rascunho enable row level security;
revoke all on public.amigos_fila5_contexto_rascunho, public.amigos_fila5_operacoes_rascunho,
  public.amigos_fila5_movimentos_rascunho from public, anon, authenticated, service_role;
do $permissions$
declare
  papel text;
  tabela text;
  privilegio text;
begin
  foreach papel in array array['anon', 'authenticated', 'service_role'] loop
    foreach tabela in array array['public.amigos_fila5_contexto_rascunho',
      'public.amigos_fila5_operacoes_rascunho', 'public.amigos_fila5_movimentos_rascunho'] loop
      foreach privilegio in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
        if pg_catalog.has_table_privilege(papel, tabela, privilegio) then
          raise exception 'Permissao herdada ou direta indevida: %, %, %', papel, tabela, privilegio;
        end if;
      end loop;
    end loop;
  end loop;
end;
$permissions$;

-- Substituicao experimental da invalidadora da PREPARACAO, nao da previa.
-- Mudanca apenas em balance nao altera a fotografia das vagas. As demais
-- mudancas continuam invalidando, salvo contexto interno transacional.
-- Futuras RPCs so podem usar contexto interno se atualizarem as filas e
-- obrigacoes afetadas na MESMA transacao; erros devem reverter tudo.
create or replace function public.amigos_fila5_invalidar_importacao()
returns trigger language plpgsql security definer set search_path = ''
as $function$
begin
  if tg_op = 'UPDATE' then
    if new.email is not distinct from old.email
      and jsonb_typeof(new.user_data->'state') = 'object'
      and jsonb_typeof(old.user_data->'state') = 'object'
      and ((new.user_data->'state') - 'balance') is not distinct from
          ((old.user_data->'state') - 'balance') then
      return null;
    end if;
    if new.email is not distinct from old.email
      and new.user_data->'state' is not distinct from old.user_data->'state' then
      return null;
    end if;
    if new.email is not distinct from old.email and exists (
      select 1 from public.amigos_fila5_contexto_rascunho
      where processo = pg_catalog.pg_backend_pid()
        and transacao = pg_catalog.txid_current()
    ) then
      return null;
    end if;
  end if;
  update public.amigos_fila5_importacao
    set status = 'desatualizada', invalidada_em = clock_timestamp()
    where id = true and status = 'preparada';
  return null;
end;
$function$;
revoke all on function public.amigos_fila5_invalidar_importacao() from public, anon, authenticated, service_role;

-- Ordem proposta; deve ser reconciliada com TODAS as funcoes instaladas.
-- Deadlock ou conflito de serializacao exige repeticao segura pelo chamador.
-- Ainda NAO verifica elegibilidade, fundos, fatura, historico ou versoes dos
-- gatilhos. Nao existem aqui mudancas de saldo, caixa ou fila.
create function public.amigos_fila5_executar_rascunho(
  p_tipo text, p_operacao_id uuid, p_chave_negocio text, p_requisicao jsonb
)
returns jsonb language plpgsql security definer set search_path = ''
as $function$
declare
  existente public.amigos_fila5_operacoes_rascunho%rowtype;
begin
  if p_tipo is null or p_tipo not in ('compra', 'inicial', 'bloqueio', 'fatura')
    or p_operacao_id is null or p_chave_negocio is null or btrim(p_chave_negocio) = ''
    or jsonb_typeof(p_requisicao) is distinct from 'object' then
    raise exception 'Identificacao da operacao invalida' using errcode = '22023';
  end if;
  perform 1 from public.amigos_caixa_configuracao where id = true for update;
  if not found then raise exception 'Configuracao do caixa nao encontrada'; end if;
  perform pg_catalog.pg_advisory_xact_lock(887562450001::bigint);
  lock table public.amigos_usuarios in share row exclusive mode;
  lock table public.amigos_caixa in share row exclusive mode;
  lock table public.amigos_fila5_vagas in share row exclusive mode;
  perform 1 from public.amigos_fila5_importacao where id = true and status = 'preparada' for update;
  if not found then raise exception 'Preparacao ausente ou desatualizada'; end if;
  select * into existente from public.amigos_fila5_operacoes_rascunho
    where operacao_id = p_operacao_id or chave_negocio = p_chave_negocio limit 1;
  if found then
    if existente.operacao_id is distinct from p_operacao_id
      or existente.chave_negocio is distinct from p_chave_negocio
      or existente.tipo is distinct from p_tipo
      or existente.requisicao is distinct from p_requisicao then
      raise exception 'Identificador ou chave de negocio reutilizado' using errcode = '22023';
    end if;
    raise exception 'Rascunho bloqueado: repeticao ainda nao implementada';
  end if;
  insert into public.amigos_fila5_operacoes_rascunho
    (operacao_id, chave_negocio, tipo, requisicao)
  values (p_operacao_id, p_chave_negocio, p_tipo, p_requisicao);
  insert into public.amigos_fila5_contexto_rascunho (processo, transacao, operacao_id)
  values (pg_catalog.pg_backend_pid(), pg_catalog.txid_current(), p_operacao_id);
  raise exception 'Rascunho bloqueado: regras financeiras e de fila nao implementadas';
end;
$function$;

create function public.amigos_fila5_compra_rascunho(p_operacao_id uuid, p_chave_negocio text, p_requisicao jsonb)
returns jsonb language sql security definer set search_path = ''
as $function$ select public.amigos_fila5_executar_rascunho('compra', $1, $2, $3) $function$;
create function public.amigos_fila5_inicial_rascunho(p_operacao_id uuid, p_chave_negocio text, p_requisicao jsonb)
returns jsonb language sql security definer set search_path = ''
as $function$ select public.amigos_fila5_executar_rascunho('inicial', $1, $2, $3) $function$;
create function public.amigos_fila5_bloqueio_rascunho(p_operacao_id uuid, p_chave_negocio text, p_requisicao jsonb)
returns jsonb language sql security definer set search_path = ''
as $function$ select public.amigos_fila5_executar_rascunho('bloqueio', $1, $2, $3) $function$;
create function public.amigos_fila5_fatura_rascunho(p_operacao_id uuid, p_chave_negocio text, p_requisicao jsonb)
returns jsonb language sql security definer set search_path = ''
as $function$ select public.amigos_fila5_executar_rascunho('fatura', $1, $2, $3) $function$;
revoke all on function public.amigos_fila5_executar_rascunho(text, uuid, text, jsonb),
  public.amigos_fila5_compra_rascunho(uuid, text, jsonb),
  public.amigos_fila5_inicial_rascunho(uuid, text, jsonb),
  public.amigos_fila5_bloqueio_rascunho(uuid, text, jsonb),
  public.amigos_fila5_fatura_rascunho(uuid, text, jsonb)
  from public, anon, authenticated, service_role;

-- REGRAS A IMPLEMENTAR E TESTAR ANTES DE REMOVER O BLOQUEIO:
-- * Compra: uma entrada no caixa e 1, 2 ou 3 vagas independentes na Inicial.
-- * Inicial: somente a primeira vaga, credito de 500 centavos, uma saida no
--   caixa, movimento para o fim da Retroalimentacao e reindexacao da Inicial.
--   Criar reserva de 500 centavos por vaga nova, alem de preservar as antigas.
-- * Retroalimentacao: bloquear no maximo a proxima vaga apta, criar uma
--   obrigacao e creditar 1000 centavos uma unica vez; se faltar caixa,
--   conservar bloqueio/fatura e registrar credito pendente recuperavel,
--   mesmo que a fatura seja aprovada antes de o credito ser liquidado.
--   Uma mesma conta pode ter varias faturas independentes ativas; o campo
--   legado state.manualCycleBlock, sozinho, nao representa essa situacao.
-- * Fatura: confirmar e aprovar antes de liberar e reindexar; respeitar as
--   tres vagas que compartilham uma obrigacao e os desbloqueios ja aprovados
--   que exigem apenas movimentacao, sem nova cobranca. Nao inventar fatura
--   historica sem vinculo nem presumir pago um bloqueio nao localizado.
-- * A identidade de cada evento deve impedir repeticao mesmo com UUID novo;
--   gravar saldo, caixa, movimentacoes e resultado na mesma transacao.
-- * Escolher UMA fonte para cada saida: se a nova RPC registrar no caixa,
--   conciliar o gatilho amigos_caixa_registrar_ciclos para nao registrar
--   outra saida. Nao desativar globalmente os gatilhos existentes.
-- * Impedir a regra 50/50 APENAS no novo fluxo de R$ 5; preservar R$ 10.
--   Validar as versoes instaladas e os controles de privilegio, nao assumir
--   que uma variavel de sessao seja uma fronteira de seguranca.
-- * Preservar/reconciliar reservas da retroalimentacao e do caixa de R$ 10;
--   nao contar duas vezes as reservas historicas de bloqueios agrupados.
--   Testar saldo disponivel antes do credito e rejeitar saida sem fundos.
-- * Confirmar as permissoes, bloquear chamadas legadas conflitantes de R$ 5
--   e testar simultaneidade real, retries, rollback, saldo pendente e R$ 10.
-- * Integrar backend e telas antes de qualquer ativacao; NAO rodar este
--   rascunho em producao. Sua transacao sempre e revertida.
rollback;
