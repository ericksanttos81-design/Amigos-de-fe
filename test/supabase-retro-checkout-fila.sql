-- Somente em banco de teste vazio, após as migrações da fila e do checkout.
begin;
do $test$
declare
  quantity integer;
  test_email text;
  generation text;
  item public.amigos_fila_operacional%rowtype;
  result jsonb;
  checkout text;
begin
  if exists (select 1 from public.amigos_usuarios)
    or exists (select 1 from public.amigos_fila_operacional)
    or exists (select 1 from public.amigos_retro_checkout_envios)
    or exists (select 1 from public.amigos_caixa) then
    raise exception 'O teste exige banco isolado com usuarios, fila e caixa vazios';
  end if;
  insert into public.amigos_pix_config (setting_name, setting_value)
  values ('payment_plans', jsonb_build_object(
    '5', jsonb_build_object('checkout_url', 'https://example.test/one'),
    '10', jsonb_build_object('checkout_url', 'https://example.test/two', 'checkout_url_10', 'https://example.test/other'),
    '15', jsonb_build_object('checkout_url', 'https://example.test/three')))
  on conflict (setting_name) do update set setting_value = excluded.setting_value;

  for quantity in 1..3 loop
    test_email := 'retro-' || quantity || '@example.test';
    generation := 'test-' || quantity;
    insert into public.amigos_usuarios (email, name, user_data)
    values (test_email, 'Teste', jsonb_build_object(
      'accountGeneration', generation, 'state', jsonb_build_object(
        'cycleDeletions', '[]'::jsonb, 'cycleReentries', '[]'::jsonb,
        'positionPurchases', jsonb_build_array(jsonb_build_object(
          'id', 'p-' || quantity, 'status', 'aprovado', 'approvedAt', quantity,
          'unitValue', 5, 'quantity', quantity, 'consolidatedQueue', true)))));
    perform public.amigos_fila_operacional_sincronizar();
    select * into item from public.amigos_fila_operacional f where f.email = test_email;
    update public.amigos_fila_operacional set stage = 'retro', revision = 1 where id = item.id;
    result := public.amigos_retro_checkout_enviar(item.id, 1, test_email, generation, false, null, 'amigos_pix_config', '');
    if result->'quantity' is distinct from to_jsonb(quantity) then raise exception 'Quantidade incorreta'; end if;
    begin
      perform public.amigos_retro_checkout_enviar(item.id, 1, test_email, generation, true, quantity,
        'amigos_pix_config', 'https://example.test/other');
      raise exception 'Checkout incorreto aceito';
    exception when raise_exception then
      if sqlerrm = 'Checkout incorreto aceito' then raise; end if;
    end;
    checkout := case quantity when 1 then 'https://example.test/one'
      when 2 then 'https://example.test/two' else 'https://example.test/three' end;
    result := public.amigos_retro_checkout_enviar(item.id, 1, test_email, generation, true, quantity, 'amigos_pix_config', checkout);
    if result->'duplicate' is distinct from 'false'::jsonb then raise exception 'Primeiro envio inválido'; end if;
    result := public.amigos_retro_checkout_enviar(item.id, 1, test_email, generation, true, quantity, 'amigos_pix_config', checkout);
    if result->'duplicate' is distinct from 'true'::jsonb then raise exception 'Envio duplicado não detectado'; end if;
    update public.amigos_fila_operacional set stage = 'initial', revision = 2 where id = item.id;
    begin
      perform public.amigos_retro_checkout_enviar(item.id, 1, test_email, generation, true, quantity, 'amigos_pix_config', checkout);
      raise exception 'Posicao antiga aceita';
    exception when raise_exception then
      if sqlerrm = 'Posicao antiga aceita' then raise; end if;
    end;
  end loop;
  if (select count(*) from public.amigos_retro_checkout_envios) <> 3
    or exists (select 1 from public.amigos_caixa) then
    raise exception 'Envios ou caixa invalidos';
  end if;
end;
$test$;
rollback;
