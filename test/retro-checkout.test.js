const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { scryptSync, randomUUID } = require('node:crypto');
const { createServer, createInitialState } = require('../server');
const { initialQuantity } = require('../retro-checkout');

test('checkout usa a configuração atual, registra envio e preserva aprovação e caixa', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-retro-checkout-'));
  const password = 'senha-de-teste';
  const salt = Buffer.alloc(16, 5);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const ownerEmail = 'owner@example.test';
  const otherEmail = 'other@example.test';
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  for (const quantity of [1, 2, 3]) {
    const usersFilePath = path.join(directory, `${quantity}.json`);
    const state = createInitialState();
    state.balance = 12;
    state.positionPurchases = [{
      id: 'purchase', status: 'aprovado', approvedAt: 1, unitValue: 5, quantity,
      consolidatedQueue: true, balanceCredited: false
    }];
    const otherState = createInitialState();
    otherState.positionPurchases = [{
      id: 'other-purchase', status: 'aprovado', approvedAt: 2, unitValue: 5,
      quantity: 1, consolidatedQueue: true, balanceCredited: false
    }];
    const plans = {
      5: { checkout_url: 'https://example.test/5' },
      10: { checkout_url: 'https://example.test/5-2', checkout_url_10: 'https://example.test/10-1' },
      15: { checkout_url: 'https://example.test/5-3' }
    };
    await fs.writeFile(usersFilePath, JSON.stringify({
      paymentPlans: plans, cashHistoryInUsers: true,
      cashPurchaseEntries: [{ id: 'funding', type: 'entrada', amount_cents: 10000 }],
      users: {
        [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
        [ownerEmail]: { email: ownerEmail, passwordHash, state },
        [otherEmail]: { email: otherEmail, passwordHash, state: otherState }
      }
    }));
    server = createServer({ usersFilePath, supabaseEnabled: false });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    async function login(email) {
      const response = await fetch(`${url}/api/login`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';', 1)[0];
    }
    const admin = await login(adminEmail);
    const owner = await login(ownerEmail);
    const other = await login(otherEmail);
    async function call(route, cookie, body) {
      return fetch(`${url}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    }
    const overview = async () => (await (await call('/api/admin/overview', admin)).json()).operationalQueue;
    const move = (item) => call('/api/admin/operational-queue/move', admin,
      { id: item.id, revision: item.revision, stage: item.stage, amountCents: item.accountedAmountCents });
    assert.equal((await move((await overview()).find((entry) => entry.sourceId === 'purchase'))).status, 200);
    const legacyAttempt = await call('/api/admin/cycle-positions/approve', admin,
      { email: ownerEmail, purchaseId: 'purchase', positionIndex: 0, approvedAt: 1 });
    assert.equal(legacyAttempt.status, 409);
    assert.equal((await legacyAttempt.json()).code, 'CYCLE_POSITION_IN_RETRO');
    assert.equal((await move((await overview()).find((entry) => entry.sourceId === 'other-purchase'))).status, 200);
    let position = (await overview()).find((entry) => entry.sourceId === 'purchase');
    const second = (await overview()).find((entry) => entry.sourceId === 'other-purchase');
    const queues = await (await call('/api/queues', owner)).json();
    assert.deepEqual(queues.retro5[0].checkoutPosition, { id: position.id, revision: position.revision });
    const otherQueues = await (await call('/api/queues', other)).json();
    assert.equal(otherQueues.retro5[1].checkoutPosition, undefined);
    assert.equal((await call('/api/retro-checkout/preview', other, { id: second.id, revision: second.revision })).status, 409);
    const payload = { id: position.id, revision: position.revision };
    assert.equal((await call('/api/retro-checkout/preview', other, payload)).status, 409);
    const preview = await (await call('/api/retro-checkout/preview', owner, payload)).json();
    assert.deepEqual(preview, { quantity, amount: quantity * 5, profit: quantity * 10, configured: true });
    assert.equal((await call('/api/retro-checkout/send', owner, { ...payload, quantity: quantity % 3 + 1 })).status, 409);
    const checkoutPlans = {
      '5-1': '', '5-2': 'https://example.test/updated-2', '5-3': 'https://example.test/updated-3',
      '10-1': 'https://example.test/distinct-10', '10-2': '', '10-3': ''
    };
    assert.equal((await call('/api/admin/payment-plans', admin, { checkoutPlans })).status, 200);
    if (quantity === 1) {
      assert.equal((await (await call('/api/retro-checkout/preview', owner, payload)).json()).configured, false);
      const missing = await call('/api/retro-checkout/send', owner, { ...payload, quantity });
      assert.equal(missing.status, 409);
      assert.match((await missing.json()).error, /não foi configurado/);
      checkoutPlans['5-1'] = 'https://example.test/updated-1';
      assert.equal((await call('/api/admin/payment-plans', admin, { checkoutPlans })).status, 200);
    }
    const before = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
    const submitted = await call('/api/retro-checkout/send', owner, { ...payload, quantity });
    assert.equal(submitted.status, 200);
    assert.deepEqual(await submitted.json(), {
      quantity, amount: quantity * 5, profit: quantity * 10, configured: true,
      checkoutUrl: `https://example.test/updated-${quantity}`, duplicate: false
    });
    assert.equal((await (await call('/api/retro-checkout/send', owner, { ...payload, quantity })).json()).duplicate, true);
    const after = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
    assert.equal(after.retroCheckoutSubmissions.length, 1);
    assert.deepEqual(after.cashPurchaseEntries, before.cashPurchaseEntries);
    assert.equal(after.users[ownerEmail].state.balance, 12);
    position = (await overview()).find((entry) => entry.sourceId === 'purchase');
    assert.equal(position.retroCheckoutSubmitted, true);
    assert.equal((await move(position)).status, 200);
    const returned = (await overview()).find((entry) => entry.sourceId === 'purchase');
    assert.equal(returned.stage, 'initial');
    assert.equal(returned.purchasedPositions, quantity);
    assert.equal(returned.retroCheckoutSubmitted, false);
    assert.equal((await call('/api/retro-checkout/send', owner, { ...payload, quantity })).status, 409);
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = null;
  }
});

test('quantidade vem da compra inicial e usa fallback para histórico ausente', () => {
  const entry = { sourceType: 'reentry', sourceId: 'retro' };
  const state = {
    cycleReentries: [{ id: 'retro', sourceType: 'purchase', sourceId: 'purchase', unitValue: 5 }],
    positionPurchases: [{ id: 'purchase', status: 'aprovado', unitValue: 5, quantity: 3, consolidatedQueue: true }]
  };
  assert.equal(initialQuantity(state, entry), 3);
  assert.equal(initialQuantity({ ...state, positionPurchases: [] }, entry), 1);
  assert.equal(initialQuantity({ ...state, positionPurchases: [{ ...state.positionPurchases[0], quantity: undefined }] }, entry), 1);
  assert.equal(initialQuantity({ ...state, positionPurchases: [{ ...state.positionPurchases[0], consolidatedQueue: false }] }, entry), 1);
  assert.throws(() => initialQuantity({ ...state, positionPurchases: [{ ...state.positionPurchases[0], quantity: 4 }] }, entry));
});

test('Supabase consulta o plano atualizado de 2 posições de R$ 5, não o de R$ 10', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-retro-supabase-'));
  const password = 'senha-de-teste';
  const salt = Buffer.alloc(16, 6);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const email = 'owner@example.test';
  const generation = randomUUID();
  const state = createInitialState();
  state.positionPurchases = [{ id: 'purchase', status: 'aprovado', approvedAt: 1,
    unitValue: 5, quantity: 2, consolidatedQueue: true, balanceCredited: false }];
  const user = { email, name: 'Pessoa', passwordHash, accountGeneration: generation, state };
  const rows = new Map([[email, { email, name: user.name, user_data: user }]]);
  let plans = { 10: { checkout_url: 'https://example.test/old', checkout_url_10: 'https://example.test/ten' } };
  const position = { id: randomUUID(), email, name: 'Pessoa', unitValue: 5, sourceType: 'purchase',
    sourceId: 'purchase', positionIndex: 0, approvedAt: 1, purchasedPositions: 2,
    blocked: false, stage: 'retro', order: 1, revision: 1 };
  let submitPayload;
  const ok = (data) => new Response(JSON.stringify(data), { status: 200 });
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const resource = url.pathname.split('/').pop();
    if (resource === 'amigos_usuarios') {
      if (options.method === 'GET') return ok([...rows.values()]);
      for (const row of JSON.parse(options.body)) rows.set(row.email, row);
      return new Response(null, { status: 204 });
    }
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(resource)) {
      return ok(resource === 'amigos_pix_config' && url.searchParams.get('setting_name') === 'eq.payment_plans'
        ? [{ setting_value: plans }] : []);
    }
    if (resource === 'amigos_fila_operacional_listar') return ok([position]);
    if (resource === 'amigos_retro_checkout_enviar') {
      const body = JSON.parse(options.body);
      assert.equal(body.p_id, position.id);
      assert.equal(body.p_generation, generation);
      if (body.p_submit) submitPayload = body;
      return ok({ quantity: 2, duplicate: false });
    }
    throw new Error(`Chamada Supabase inesperada: ${options.method} ${resource}`);
  };
  const server = createServer({ usersFilePath: path.join(directory, 'users.json'),
    supabaseUrl: 'https://supabase.example.test', supabaseSecretKey: 'test-secret', fetchImpl });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const call = (action, body) => fetch(`${base}/api/retro-checkout/${action}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const selection = { id: position.id, revision: position.revision };
  assert.equal((await (await call('preview', selection)).json()).configured, true);
  plans = { 10: { checkout_url: 'https://example.test/new', checkout_url_10: 'https://example.test/ten' } };
  const response = await call('send', { ...selection, quantity: 2 });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutUrl, 'https://example.test/new');
  assert.equal(submitPayload.p_plan_table, 'amigos_pix_config');
  assert.equal(submitPayload.p_checkout_url, 'https://example.test/new');
});

test('as duas telas exibem o aviso e redirecionam somente após enviar', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const start = html.indexOf("    const retroCheckoutDialog = document.querySelector(");
    const end = html.indexOf('    function renderLegacyQueue(', start);
    assert.ok(start !== -1 && end !== -1);
    const elements = Object.fromEntries(['dialog', 'details', 'status', 'send', 'close'].map((name) => [name, {
      addEventListener(_type, listener) { this.listener = listener; },
      showModal() { this.open = true; }, close() { this.open = false; }
    }]));
    let configured = false;
    let redirected = '';
    const calls = [];
    const context = {
      document: { querySelector: (selector) => elements[selector.replace('#retro-checkout-', '')] },
      request: async (route, options) => {
        calls.push([route, JSON.parse(options.body)]);
        return route.endsWith('/preview') ? { quantity: 2, amount: 10, profit: 20, configured }
          : { quantity: 2, checkoutUrl: 'https://example.test/updated-2' };
      },
      window: { location: { assign: (url) => { redirected = url; } } }, URL
    };
    const open = vm.runInNewContext(`${html.slice(start, end)}; openRetroCheckout`, context);
    await open({ id: 'id', revision: 1 });
    assert.equal(elements.send.disabled, true);
    assert.match(elements.status.textContent, /não foi configurado/);
    configured = true;
    await open({ id: 'id', revision: 1 });
    assert.match(elements.details.textContent, /Enviar ao ADM para receber seus lucros de R\$ 20/);
    assert.equal(redirected, '');
    await elements.send.listener();
    assert.equal(calls.at(-1)[0], '/api/retro-checkout/send');
    assert.equal(redirected, 'https://example.test/updated-2');
  }
});
