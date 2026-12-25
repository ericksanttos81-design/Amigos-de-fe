-- Somente em banco de teste vazio, apos a preparacao da fila de R$ 5.
begin;

do $test$
begin
  if exists (select 1 from public.amigos_fila5_vagas) then
    raise exception 'O teste exige uma fila preparada vazia';
  end if;

  insert into public.amigos_fila5_vagas
    (email, origem_tipo, origem_id, origem_indice, origem_registro, queue_type,
     queue_position, aprovado_em, ordem_registro, bloqueada, confirmacao_movimentacao)
  values
    ('teste@example.invalid', 'purchase', 'a', 0, '{}'::jsonb, 'inicial', 1, 1, 1, false, false),
    ('teste@example.invalid', 'purchase', 'b', 0, '{}'::jsonb, 'inicial', 2, 2, 2, false, false),
    ('teste@example.invalid', 'reentry', 'c', 0, '{}'::jsonb, 'retroalimentacao', 1, 3, 3, false, false);

  update public.amigos_fila5_vagas
    set queue_position = case queue_position when 1 then 2 else 1 end
    where queue_type = 'inicial';
  set constraints amigos_fila5_posicao_unica immediate;
  set constraints amigos_fila5_posicao_unica deferred;

  begin
    update public.amigos_fila5_vagas set queue_position = 1 where queue_type = 'inicial';
    set constraints amigos_fila5_posicao_unica immediate;
    raise exception 'Posicao duplicada foi aceita';
  exception when unique_violation then
    null;
  end;

  if (select count(*) from public.amigos_fila5_vagas where queue_type = 'inicial') <> 2
    or (select count(*) from public.amigos_fila5_vagas
      where queue_type = 'retroalimentacao' and queue_position = 1) <> 1 then
    raise exception 'Reindexacao ou rollback invalidos';
  end if;
end;
$test$;

rollback;
