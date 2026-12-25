-- PREPARACAO DA MIGRACAO DA FILA DE R$ 5; NAO ATIVA O NOVO CICLO.
-- Faca backup e valide em banco de teste antes de executar o arquivo inteiro.
-- A aplicacao atual continua usando os dados anteriores; backend e telas nao foram atualizados.
-- Qualquer alteracao posterior de contas ou estados invalida a preparacao.
-- Nao ative nem use as tabelas para pagamentos antes de atualizar e validar o backend.
-- Os tres registros de um bloqueio agrupado referenciam uma unica obrigacao.
-- Uma solicitacao aprovada exige confirmacao de movimentacao, nao nova cobranca.
-- Fatura sem vinculo explicito nao e inventada nem considerada paga.
-- Nenhuma funcao de transicao, credito ou pagamento e criada por este arquivo.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
lock table public.amigos_usuarios in share row exclusive mode;

do $validation$
declare
  person record;
  item jsonb;
  block jsonb;
begin
  if to_regclass('public.amigos_fila5_importacao') is not null
    or to_regclass('public.amigos_fila5_obrigacoes') is not null
    or to_regclass('public.amigos_fila5_vagas') is not null
    or to_regprocedure('public.amigos_fila5_invalidar_importacao()') is not null then
    raise exception 'Uma preparacao de fila ja existe; nenhuma alteracao foi aplicada';
  end if;
  for person in select email, user_data from public.amigos_usuarios loop
    if jsonb_typeof(coalesce(person.user_data->'state'->'positionPurchases', '[]'::jsonb)) <> 'array'
      or jsonb_typeof(coalesce(person.user_data->'state'->'cycleReentries', '[]'::jsonb)) <> 'array'
      or jsonb_typeof(coalesce(person.user_data->'state'->'cycleDeletions', '[]'::jsonb)) <> 'array' then
      raise exception 'Historico em formato invalido; nenhuma alteracao foi aplicada';
    end if;
    block := person.user_data->'state'->'manualCycleBlock';
    if person.user_data->'state'->'needsNextCycle' = 'true'::jsonb then
      raise exception 'Bloqueio de proximo ciclo sem vaga identificada exige revisao';
    end if;
    if person.user_data->'state' ? 'needsNextCycle'
      and jsonb_typeof(person.user_data->'state'->'needsNextCycle') is distinct from 'boolean' then
      raise exception 'Bloqueio de proximo ciclo em formato invalido exige revisao';
    end if;
    if block is not null and block <> 'null'::jsonb
      and (jsonb_typeof(block) is distinct from 'object'
        or jsonb_typeof(block->'active') is distinct from 'boolean') then
      raise exception 'Bloqueio em formato invalido exige revisao';
    end if;
    if block->'active' = 'true'::jsonb then
      if block->>'sourceType' is distinct from 'reentry'
        or coalesce(block->>'id', '') = ''
        or coalesce(block->>'sourceId', '') = ''
        or block->'positionIndex' is distinct from '0'::jsonb
        or jsonb_typeof(block->'approvedAt') is distinct from 'number'
        or coalesce(block->>'approvedAt', '') !~ '^[1-9][0-9]{0,15}$'
        or jsonb_typeof(block->'unitValue') is distinct from 'number'
        or coalesce(block->>'unitValue', '') not in ('5', '10')
        or jsonb_typeof(block->'quantity') is distinct from 'number'
        or coalesce(block->>'quantity', '') !~ '^[123]$'
        or jsonb_typeof(block->'amount') is distinct from 'number' then
        raise exception 'Bloqueio sem origem ou valores validos exige revisao';
      end if;
      if (block->>'amount')::numeric <> (block->>'unitValue')::numeric * (block->>'quantity')::numeric then
        raise exception 'Valor do bloqueio exige revisao';
      end if;
      if (select count(*) from jsonb_array_elements(coalesce(person.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
          where r->>'id' = block->>'sourceId'
            and r->'approvedAt' = block->'approvedAt'
            and r->'unitValue' = block->'unitValue'
            and coalesce(r->'quantity', '1'::jsonb) = block->'quantity') <> 1
        or (select count(*) from jsonb_array_elements(coalesce(person.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
          where r->>'id' = block->>'sourceId') <> 1 then
        raise exception 'Origem do bloqueio ausente, duplicada ou divergente';
      end if;
      if exists (
        select 1 from jsonb_array_elements(coalesce(person.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d
        where d->>'sourceType' = 'reentry' and d->>'sourceId' = block->>'sourceId'
          and d->'positionIndex' = '0'::jsonb and d->'approvedAt' = block->'approvedAt'
      ) then
        raise exception 'Vaga bloqueada e excluida exige revisao';
      end if;
      if exists (
        select 1 from jsonb_array_elements(coalesce(person.user_data->'state'->'cycleReentries', '[]'::jsonb)) r
        where r->>'sourceType' = 'reentry' and r->>'sourceId' = block->>'sourceId'
          and r->'sourcePositionIndex' = '0'::jsonb
          and r->'stage3Approved' is distinct from 'true'::jsonb
          and not exists (
            select 1 from jsonb_array_elements(coalesce(person.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d
            where d->>'sourceType' = 'reentry' and d->>'sourceId' = r->>'id'
              and d->'positionIndex' = '0'::jsonb and d->'approvedAt' = r->'approvedAt'
          )
      ) or exists (
        select 1 from jsonb_array_elements(coalesce(person.user_data->'state'->'positionPurchases', '[]'::jsonb)) p
        where p->>'cycleUnlockBlockId' = block->>'id' and p->>'status' = 'aprovado'
      ) then
        raise exception 'Bloqueio com possivel vaga duplicada ou fatura aprovada exige revisao';
      end if;
    end if;
    if exists (
      select 1 from jsonb_array_elements(coalesce(person.user_data->'state'->'positionPurchases', '[]'::jsonb)) p(item)
      where p.item->>'status' = 'aprovado' and p.item->>'unitValue' in ('5', '10')
        and (not (p.item ? 'quantity') or
          jsonb_typeof(coalesce(p.item->'cycleDepartures', '[]'::jsonb)) <> 'array' or
          jsonb_typeof(coalesce(p.item->'cycleApprovals', '[]'::jsonb)) <> 'array')
    ) then
      raise exception 'Compra com quantidade ou historico invalido; nenhuma alteracao foi aplicada';
    end if;
    for item in
      select value from jsonb_array_elements(coalesce(person.user_data->'state'->'cycleDeletions', '[]'::jsonb))
    loop
      if coalesce(item->>'sourceType', '') not in ('purchase', 'reentry')
        or coalesce(item->>'sourceId', '') = ''
        or jsonb_typeof(item->'positionIndex') is distinct from 'number'
        or coalesce(item->>'positionIndex', '') !~ '^(0|[1-9][0-9]*)$'
        or jsonb_typeof(item->'approvedAt') is distinct from 'number'
        or coalesce(item->>'approvedAt', '') !~ '^(0|[1-9][0-9]{0,15})$' then
        raise exception 'Historico de exclusao invalido; nenhuma alteracao foi aplicada';
      end if;
    end loop;
    for item in
      select value from jsonb_array_elements(coalesce(person.user_data->'state'->'positionPurchases', '[]'::jsonb))
      where value->>'status' = 'aprovado' and value->>'unitValue' in ('5', '10')
      union all
      select value from jsonb_array_elements(coalesce(person.user_data->'state'->'cycleReentries', '[]'::jsonb))
      where value->>'unitValue' in ('5', '10') and
        (value->'stage3Approved' is distinct from 'true'::jsonb
          or (block->'active' = 'true'::jsonb and block->>'sourceType' = 'reentry'
            and value->>'id' = block->>'sourceId' and value->'approvedAt' = block->'approvedAt'))
    loop
      if coalesce(item->>'id', '') = ''
        or jsonb_typeof(item->'unitValue') is distinct from 'number'
        or jsonb_typeof(item->'approvedAt') is distinct from 'number'
        or (item ? 'quantity' and jsonb_typeof(item->'quantity') is distinct from 'number')
        or coalesce(item->>'approvedAt', '') !~ '^[1-9][0-9]{0,15}$'
        or coalesce(item->>'quantity', '1') !~ '^[123]$' then
        raise exception 'Identificador, data ou quantidade exige revisao; nenhuma alteracao foi aplicada';
      end if;
      if (item->>'approvedAt')::numeric > 9007199254740991 then
        raise exception 'Data fora do intervalo seguro; nenhuma alteracao foi aplicada';
      end if;
    end loop;
  end loop;
end;
$validation$;

create temporary table amigos_fila_previa_importacao (
  email text not null,
  valor integer not null check (valor in (5, 10)),
  queue_type text check (queue_type in ('inicial', 'retroalimentacao')),
  origem_tipo text not null check (origem_tipo in ('purchase', 'reentry')),
  origem_id text not null,
  origem_indice integer not null check (origem_indice >= 0),
  aprovado_em bigint not null check (aprovado_em > 0),
  ordem_registro bigint not null check (ordem_registro > 0),
  revisao text,
  queue_position bigint,
  bloqueada boolean,
  bloqueio jsonb,
  solicitacoes_fatura jsonb not null,
  confirmacao_movimentacao boolean not null,
  primary key (email, origem_tipo, origem_id, origem_indice),
  check (bloqueada is distinct from true or
    (bloqueio is not null and queue_type = 'retroalimentacao')),
  check ((revisao is null and queue_type is not null and queue_position is not null)
    or (revisao is not null and queue_position is null
      and (queue_type is null or (bloqueada and queue_type = 'retroalimentacao'))))
) on commit drop;

with purchases as (
  select u.email, u.user_data, p.item, p.ord, slot.n,
    case when p.item->'consolidatedQueue' = 'true'::jsonb
      or p.item->'singleCycleSlot' = 'true'::jsonb then 0 else slot.n end as old_index
  from public.amigos_usuarios u
  cross join lateral jsonb_array_elements(
    coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)
  ) with ordinality as p(item, ord)
  cross join lateral generate_series(0,
    case when p.item->>'status' = 'aprovado' and p.item->>'unitValue' in ('5', '10')
      then (p.item->>'quantity')::integer - 1 else -1 end) as slot(n)
  where p.item->>'status' = 'aprovado' and p.item->>'unitValue' in ('5', '10')
), initial_entries as (
  select p.email, (p.item->>'unitValue')::integer as valor, 'inicial'::text as queue_type,
    'purchase'::text as origem_tipo, p.item->>'id' as origem_id, p.n as origem_indice,
    (p.item->>'approvedAt')::bigint as aprovado_em, p.ord as ordem_registro,
    case
      when p.item->>'unitValue' <> '5' then 'valor exige revisao'
      when p.item ? 'cycleUnlockBlockId' then 'vinculo de desbloqueio'
      when p.item->>'source' = 'referral_bonus' then 'bonus de indicacao'
      when p.item ? 'queueOrigin' and p.item->>'queueOrigin' is distinct from 'initial' then 'origem diferente'
      when p.item->'balanceCredited' is distinct from 'false'::jsonb then 'credito anterior'
      when coalesce(p.item->'cycleApprovals', '[]'::jsonb) @> jsonb_build_array(p.old_index) then 'aprovacao anterior'
      when exists (
        select 1 from jsonb_array_elements(coalesce(p.user_data->'state'->'cycleReentries', '[]'::jsonb)) r(item)
        where r.item->>'sourceType' = 'purchase' and r.item->>'sourceId' = p.item->>'id'
          and r.item->'sourcePositionIndex' = to_jsonb(p.old_index)
      ) then 'reentrada vinculada'
      else null
    end as revisao, false as bloqueada, null::jsonb as bloqueio,
    '[]'::jsonb as solicitacoes_fatura, false as confirmacao_movimentacao
  from purchases p
  where not (p.item->>'unitValue' = '5' and nullif(p.item->>'cycleUnlockBlockId', '') is not null)
    and not (coalesce(p.item->'cycleDepartures', '[]'::jsonb) @> jsonb_build_array(p.old_index))
    and not exists (
      select 1 from jsonb_array_elements(coalesce(p.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d(item)
      where d.item->>'sourceType' = 'purchase' and d.item->>'sourceId' = p.item->>'id'
        and d.item->'positionIndex' = to_jsonb(p.old_index)
        and d.item->'approvedAt' = p.item->'approvedAt'
    )
), unlock_entries as (
  select p.email, 5 as valor, 'retroalimentacao'::text as queue_type,
    'purchase'::text as origem_tipo, p.item->>'id' as origem_id, p.n as origem_indice,
    (p.item->>'approvedAt')::bigint as aprovado_em, p.ord as ordem_registro,
    null::text as revisao,
    case when blk.bloqueio is null then null
      else (blk.bloqueio->>'active')::boolean end as bloqueada,
    blk.bloqueio, jsonb_build_array(p.item) as solicitacoes_fatura,
    true as confirmacao_movimentacao
  from purchases p
  cross join lateral (
    select case when p.user_data->'state'->'manualCycleBlock'->>'id' = p.item->>'cycleUnlockBlockId'
      then p.user_data->'state'->'manualCycleBlock' end as bloqueio
  ) blk
  where p.item->>'unitValue' = '5' and nullif(p.item->>'cycleUnlockBlockId', '') is not null
    and not (coalesce(p.item->'cycleDepartures', '[]'::jsonb) @> jsonb_build_array(p.old_index))
    and not exists (
      select 1 from jsonb_array_elements(coalesce(p.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d(item)
      where d.item->>'sourceType' = 'purchase' and d.item->>'sourceId' = p.item->>'id'
        and d.item->'positionIndex' = to_jsonb(p.old_index)
        and d.item->'approvedAt' = p.item->'approvedAt'
    )
), retro_entries as (
  select u.email, (r.item->>'unitValue')::integer as valor, 'retroalimentacao'::text as queue_type,
    'reentry'::text as origem_tipo, r.item->>'id' as origem_id, slot.n as origem_indice,
    (r.item->>'approvedAt')::bigint as aprovado_em, r.ord as ordem_registro,
    case
      when r.item->>'unitValue' <> '5' then 'valor exige revisao'
      when r.item->>'sourceType' not in ('purchase', 'reentry') or r.item->>'sourceType' is null then 'origem invalida'
      when not exists (
        select 1 from jsonb_array_elements(
          case when r.item->>'sourceType' = 'purchase'
            then coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)
            else coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb) end
        ) source(item) where source.item->>'id' = r.item->>'sourceId'
      ) then 'origem nao encontrada'
      else null
    end as revisao, blk.bloqueio is not null as bloqueada, blk.bloqueio,
    coalesce(faturas.items, '[]'::jsonb) as solicitacoes_fatura,
    false as confirmacao_movimentacao
  from public.amigos_usuarios u
  cross join lateral jsonb_array_elements(
    coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb)
  ) with ordinality as r(item, ord)
  cross join lateral (
    select case when u.user_data->'state'->'manualCycleBlock'->'active' = 'true'::jsonb
      and u.user_data->'state'->'manualCycleBlock'->>'sourceType' = 'reentry'
      and u.user_data->'state'->'manualCycleBlock'->>'sourceId' = r.item->>'id'
      and u.user_data->'state'->'manualCycleBlock'->'approvedAt' = r.item->'approvedAt'
      then u.user_data->'state'->'manualCycleBlock' end as bloqueio
  ) blk
  cross join lateral (
    select jsonb_agg(jsonb_build_object('id', p.item->'id', 'status', p.item->'status',
      'unitValue', p.item->'unitValue', 'paymentQuantity', p.item->'paymentQuantity')
      order by p.item->>'id') as items
    from jsonb_array_elements(coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)) p(item)
    where blk.bloqueio is not null and p.item->>'cycleUnlockBlockId' = blk.bloqueio->>'id'
  ) faturas
  cross join lateral generate_series(0,
    case when r.item->>'unitValue' in ('5', '10')
      and (r.item->'stage3Approved' is distinct from 'true'::jsonb or blk.bloqueio is not null)
      then coalesce((r.item->>'quantity')::integer, 1) - 1 else -1 end) as slot(n)
  where r.item->>'unitValue' in ('5', '10')
    and (r.item->'stage3Approved' is distinct from 'true'::jsonb or blk.bloqueio is not null)
    and not exists (
      select 1 from jsonb_array_elements(coalesce(u.user_data->'state'->'cycleDeletions', '[]'::jsonb)) d(item)
      where d.item->>'sourceType' = 'reentry' and d.item->>'sourceId' = r.item->>'id'
        and d.item->'positionIndex' = '0'::jsonb and d.item->'approvedAt' = r.item->'approvedAt'
    )
), entries as (
  select * from initial_entries union all select * from unlock_entries union all select * from retro_entries
), numbered as (
  select e.email, e.valor, e.queue_type, e.origem_tipo, e.origem_id, e.origem_indice,
    e.aprovado_em, e.ordem_registro, e.revisao,
    row_number() over (
      partition by valor, queue_type order by aprovado_em, email, ordem_registro, origem_indice
    ) as queue_position, e.bloqueada, e.bloqueio, e.solicitacoes_fatura, e.confirmacao_movimentacao
  from entries e where revisao is null
), pending as (
  select email, valor, case when bloqueada then queue_type else null end as queue_type,
    origem_tipo, origem_id, origem_indice, aprovado_em, ordem_registro, revisao,
    null::bigint as queue_position, bloqueada, bloqueio, solicitacoes_fatura, confirmacao_movimentacao
  from entries where revisao is not null
)
insert into amigos_fila_previa_importacao
  (email, valor, queue_type, origem_tipo, origem_id, origem_indice, aprovado_em, ordem_registro, revisao, queue_position,
    bloqueada, bloqueio, solicitacoes_fatura, confirmacao_movimentacao)
select * from numbered union all select * from pending;

do $validation$
begin
  if exists (select 1 from amigos_fila_previa_importacao where valor = 5 and revisao is not null) then
    raise exception 'Ha vagas de R$ 5 com historico inconsistente; nenhuma alteracao foi aplicada';
  end if;
end;
$validation$;

create temporary table amigos_fila_obrigacoes_importacao on commit drop as
select p.*,
  case when p.bloqueio is not null then p.bloqueio->>'id'
    when p.confirmacao_movimentacao then p.solicitacoes_fatura->0->>'cycleUnlockBlockId'
    else null end as id_bloqueio
from amigos_fila_previa_importacao p
where p.valor = 5;

do $validation$
begin
  if exists (
    select 1 from amigos_fila_obrigacoes_importacao
    where (bloqueada is true or confirmacao_movimentacao)
      and coalesce(id_bloqueio, '') = ''
  ) then raise exception 'Obrigacao sem identificador exige revisao'; end if;
  if exists (
    select 1 from amigos_fila_obrigacoes_importacao
    where id_bloqueio is not null
    group by email, id_bloqueio
    having count(distinct bloqueio) filter (where bloqueio is not null) > 1
      or (bool_or(bloqueio is null) and bool_or(bloqueio is not null))
      or (bool_or(bloqueada is true) and bool_or(bloqueada is false))
  ) then raise exception 'Dados conflitantes para a mesma obrigacao'; end if;
end;
$validation$;

create table public.amigos_fila5_importacao (
  id boolean primary key default true check (id),
  status text not null check (status in ('preparada', 'desatualizada')),
  capturada_em timestamptz not null default clock_timestamp(),
  invalidada_em timestamptz
);

create table public.amigos_fila5_obrigacoes (
  email text not null,
  id_bloqueio text not null check (id_bloqueio <> ''),
  estado_bloqueio text not null check (estado_bloqueio in ('ativo', 'inativo', 'nao_localizado')),
  bloqueio jsonb,
  solicitacoes_fatura jsonb not null check (jsonb_typeof(solicitacoes_fatura) = 'array'),
  primary key (email, id_bloqueio)
);

insert into public.amigos_fila5_obrigacoes
  (email, id_bloqueio, estado_bloqueio, bloqueio, solicitacoes_fatura)
select o.email, o.id_bloqueio,
  case when bool_or(o.bloqueada is true) then 'ativo'
    when bool_or(o.bloqueio is not null and o.bloqueada is false) then 'inativo'
    else 'nao_localizado' end,
  (jsonb_agg(o.bloqueio) filter (where o.bloqueio is not null))->0,
  coalesce((
    select jsonb_agg(items.item order by items.item::text)
    from (
      select distinct f.item
      from amigos_fila_obrigacoes_importacao other
      cross join lateral jsonb_array_elements(other.solicitacoes_fatura) f(item)
      where other.email = o.email and other.id_bloqueio = o.id_bloqueio
    ) items
  ), '[]'::jsonb)
from amigos_fila_obrigacoes_importacao o
where o.id_bloqueio is not null
group by o.email, o.id_bloqueio;

create table public.amigos_fila5_vagas (
  email text not null,
  origem_tipo text not null check (origem_tipo in ('purchase', 'reentry')),
  origem_id text not null check (origem_id <> ''),
  origem_indice integer not null check (origem_indice >= 0),
  origem_registro jsonb not null,
  queue_type text not null check (queue_type in ('inicial', 'retroalimentacao')),
  queue_position bigint not null check (queue_position > 0),
  aprovado_em bigint not null check (aprovado_em > 0),
  ordem_registro bigint not null check (ordem_registro > 0),
  bloqueada boolean,
  id_bloqueio text,
  confirmacao_movimentacao boolean not null,
  primary key (email, origem_tipo, origem_id, origem_indice),
  constraint amigos_fila5_posicao_unica unique (queue_type, queue_position)
    deferrable initially deferred,
  foreign key (email, id_bloqueio) references public.amigos_fila5_obrigacoes (email, id_bloqueio),
  check (bloqueada is distinct from true or
    (queue_type = 'retroalimentacao' and id_bloqueio is not null)),
  check (not confirmacao_movimentacao or
    (queue_type = 'retroalimentacao' and id_bloqueio is not null))
);

insert into public.amigos_fila5_vagas
  (email, origem_tipo, origem_id, origem_indice, origem_registro, queue_type, queue_position,
    aprovado_em, ordem_registro, bloqueada, id_bloqueio, confirmacao_movimentacao)
select p.email, p.origem_tipo, p.origem_id, p.origem_indice, source.item, p.queue_type, p.queue_position,
  p.aprovado_em, p.ordem_registro, p.bloqueada, p.id_bloqueio, p.confirmacao_movimentacao
from amigos_fila_obrigacoes_importacao p
join public.amigos_usuarios u on u.email = p.email
cross join lateral jsonb_array_elements(
  case when p.origem_tipo = 'purchase'
    then coalesce(u.user_data->'state'->'positionPurchases', '[]'::jsonb)
    else coalesce(u.user_data->'state'->'cycleReentries', '[]'::jsonb) end
) source(item)
where source.item->>'id' = p.origem_id and source.item->'approvedAt' = to_jsonb(p.aprovado_em);

do $validation$
begin
  if (select count(*) from public.amigos_fila5_vagas) <>
      (select count(*) from amigos_fila_obrigacoes_importacao) then
    raise exception 'Quantidade de vagas importadas divergente';
  end if;
  if exists (
    select 1 from public.amigos_fila5_vagas
    group by queue_type
    having min(queue_position) <> 1 or max(queue_position) <> count(*)
  ) then raise exception 'Numeracao das filas invalida'; end if;
end;
$validation$;

insert into public.amigos_fila5_importacao (id, status) values (true, 'preparada');

alter table public.amigos_fila5_importacao enable row level security;
alter table public.amigos_fila5_obrigacoes enable row level security;
alter table public.amigos_fila5_vagas enable row level security;
revoke all on public.amigos_fila5_importacao, public.amigos_fila5_obrigacoes,
  public.amigos_fila5_vagas from public, anon, authenticated;
grant select on public.amigos_fila5_importacao, public.amigos_fila5_obrigacoes,
  public.amigos_fila5_vagas to service_role;

create function public.amigos_fila5_invalidar_importacao()
returns trigger language plpgsql security definer set search_path = ''
as $function$
begin
  if tg_op <> 'UPDATE' then
    update public.amigos_fila5_importacao
      set status = 'desatualizada', invalidada_em = clock_timestamp()
      where id = true and status = 'preparada';
  elsif new.email is distinct from old.email
    or new.user_data->'state' is distinct from old.user_data->'state' then
    update public.amigos_fila5_importacao
      set status = 'desatualizada', invalidada_em = clock_timestamp()
      where id = true and status = 'preparada';
  end if;
  return null;
end;
$function$;
revoke all on function public.amigos_fila5_invalidar_importacao() from public, anon, authenticated;
create trigger amigos_fila5_invalidar_importacao
  after insert or update or delete on public.amigos_usuarios
  for each row execute function public.amigos_fila5_invalidar_importacao();

commit;

select status, capturada_em, invalidada_em from public.amigos_fila5_importacao;
select queue_type, count(*) as vagas, min(queue_position) as primeira, max(queue_position) as ultima
from public.amigos_fila5_vagas group by queue_type order by queue_type;
