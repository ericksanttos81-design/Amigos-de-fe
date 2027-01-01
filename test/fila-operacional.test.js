const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { scryptSync, randomUUID } = require('node:crypto');
const { createServer, createInitialState } = require('../server');
const { syncQueueMovements } = require('../queue-movement');

test('aprovação move somente o topo e registra repasses pagos uma vez', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-fila-operacional-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-de-teste';
  const salt = Buffer.alloc(16, 1);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const users = {
    [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true,
      passwordHash, state: createInitialState() }
  };
  for (const amount of [5, 10]) {
    for (let i = 0; i < 3; i++) {
      const email = `u${amount}-${i}@example.test`;
      const state = createInitialState();
      state.balance = 12 + i;
      state.needsNextCycle = i === 0;
      state.positionPurchases = [{ id: `p${amount}-${i}`, unitValue: amount,
        quantity: i === 0 ? 2 : 1, status: 'aprovado', approvedAt: i + 1,
        balanceCredited: false }];
      if (i === 2) state.cycleReentries = [{ id: `r${amount}`, sourceType: 'purchase',
        sourceId: `p${amount}-${i}`, sourcePositionIndex: 0, unitValue: amount, quantity: 1,
        approvedAt: 4, cycleApproved: false }];
      users[email] = { email, name: email, accountGeneration: `generation-${amount}-${i}`,
        pixKey: { type: 'email', value: `pix-${amount}-${i}@example.test` }, passwordHash, state };
    }
  }
  await fs.writeFile(usersFilePath, JSON.stringify({ users, cashHistoryInUsers: true,
    cashPurchaseEntries: [{ id: 'existing', type: 'entrada', amount_cents: 100000 }] }));
  let server;
  async function start() {
    server = createServer({ usersFilePath, supabaseEnabled: false });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(`${url}/api/login`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: adminEmail, password }) });
    assert.equal(login.status, 200);
    return { url, cookie: login.headers.get('set-cookie').split(';', 1)[0] };
  }
  async function close() {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = null;
  }
  t.after(async () => {
    await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  let client = await start();
  async function overview() {
    const response = await fetch(`${client.url}/api/admin/overview`, { headers: { Cookie: client.cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).operationalQueue;
  }
  async function move(entry) {
    const response = await fetch(`${client.url}/api/admin/operational-queue/move`, {
      method: 'POST', headers: { Cookie: client.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: entry.id, stage: entry.stage, revision: entry.revision, amountCents: entry.accountedAmountCents })
    });
    return { status: response.status, data: await response.json() };
  }
  async function defer(entry) {
    const response = await fetch(`${client.url}/api/admin/operational-queue/defer`, {
      method: 'POST', headers: { Cookie: client.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: entry.id, revision: entry.revision })
    });
    return { status: response.status, data: await response.json() };
  }
  let queue = await overview();
  const adminOverviewResponse = await fetch(`${client.url}/api/admin/overview`, { headers: { Cookie: client.cookie } });
  const adminOverview = await adminOverviewResponse.json();
  assert.equal(adminOverview.users.find((user) => user.email === 'u5-0@example.test').pixKey.value, 'pix-5-0@example.test');
  const userLogin = await fetch(`${client.url}/api/login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'u5-0@example.test', password }) });
  assert.equal(userLogin.status, 200);
  const userCookie = userLogin.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await fetch(`${client.url}/api/admin/overview`, { headers: { Cookie: userCookie } })).status, 403);
  const userQueues = await (await fetch(`${client.url}/api/queues`, { headers: { Cookie: userCookie } })).text();
  assert.doesNotMatch(userQueues, /pix-5-0@example\.test|pix-5-1@example\.test/);
  const before = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  for (const amount of [5, 10]) {
    const initial = queue.filter((entry) => entry.unitValue === amount && entry.stage === 'initial');
    const retro = queue.filter((entry) => entry.unitValue === amount && entry.stage === 'retro');
    assert.equal(initial.length, 4);
    assert.equal(initial[0].purchasedPositions, 2);
    assert.equal(retro.length, 1);
    assert.equal(initial[0].blocked, true);
    assert.equal(retro[0].blocked, true);
    assert.equal((await move({ ...initial[1], accountedAmountCents: amount * 100 })).status, 409);
    const mismatch = await move({ ...initial[0], accountedAmountCents: initial[0].accountedAmountCents + 100 });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.data.code, 'OPERATIONAL_AMOUNT_CHANGED');
    const results = await Promise.all([move(initial[0]), move(initial[0])]);
    assert.deepEqual(results.map((result) => result.status), [200, 200]);
    assert.deepEqual(results.map((result) => result.data.duplicate).sort(), [false, true]);
    queue = await overview();
    assert.deepEqual(queue.filter((entry) => entry.unitValue === amount && entry.stage === 'initial')
      .map((entry) => entry.id), initial.slice(1).map((entry) => entry.id));
    assert.deepEqual(queue.filter((entry) => entry.unitValue === amount && entry.stage === 'retro')
      .map((entry) => entry.id), [retro[0].id, initial[0].id]);
    let retroQueue = queue.filter((entry) => entry.unitValue === amount && entry.stage === 'retro');
    assert.deepEqual(retroQueue.map((entry) => entry.blocked), [true, false]);
    const publicResponse = await fetch(`${client.url}/api/queues`, { headers: { Cookie: client.cookie } });
    assert.equal(publicResponse.status, 200);
    const publicQueues = await publicResponse.json();
    const publicRetro = (amount === 5 ? publicQueues.retro5 : publicQueues[10])
      .filter((entry) => entry.entryType === 'reentry');
    assert.deepEqual(publicRetro.map((entry) => entry.blocked), [true, false]);
    assert.equal((await defer(retroQueue[0])).status, 200);
    queue = await overview();
    retroQueue = queue.filter((entry) => entry.unitValue === amount && entry.stage === 'retro');
    assert.deepEqual(retroQueue.map((entry) => entry.id), [initial[0].id, retro[0].id]);
    assert.deepEqual(retroQueue.map((entry) => entry.blocked), [true, false]);
    assert.equal((await defer(retroQueue[0])).status, 200);
    queue = await overview();
    retroQueue = queue.filter((entry) => entry.unitValue === amount && entry.stage === 'retro');
    assert.deepEqual(retroQueue.map((entry) => entry.blocked), [true, false]);
    const retroResults = await Promise.all([move(retroQueue[0]), move(retroQueue[0])]);
    assert.deepEqual(retroResults.map((result) => result.status), [200, 200]);
    assert.deepEqual(retroResults.map((result) => result.data.duplicate).sort(), [false, true]);
    if (amount === 5) {
      const oldApproval = await fetch(`${client.url}/api/admin/cycle-stage3/approve`, {
        method: 'POST', headers: { Cookie: client.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'u5-2@example.test', entryId: 'r5', approvedAt: 4 })
      });
      assert.equal(oldApproval.status, 409);
      assert.equal((await oldApproval.json()).code, 'CYCLE_RETRO_ALREADY_APPROVED');
    }
    queue = await overview();
    assert.deepEqual(queue.filter((entry) => entry.unitValue === amount && entry.stage === 'initial')
      .map((entry) => entry.id), [...initial.slice(1).map((entry) => entry.id), retro[0].id]);
    assert.deepEqual(queue.filter((entry) => entry.unitValue === amount && entry.stage === 'retro')
      .map((entry) => entry.id), [initial[0].id]);
    assert.equal(queue.find((entry) => entry.id === retro[0].id).blocked, false);
    assert.equal(queue.find((entry) => entry.id === initial[0].id).blocked, true);
  }
  const publicResponse = await fetch(`${client.url}/api/queues`, { headers: { Cookie: client.cookie } });
  assert.equal(publicResponse.status, 200);
  const publicQueues = await publicResponse.json();
  for (const amount of [5, 10]) {
    const displayed = amount === 5 ? [...publicQueues[5], ...publicQueues.retro5] : publicQueues[10];
    for (const [stage, type] of [['initial', 'purchase'], ['retro', 'reentry']]) {
      const expected = queue.filter((entry) => entry.unitValue === amount && entry.stage === stage);
      const actual = displayed.filter((entry) => entry.entryType === type);
      assert.deepEqual(actual.map((entry) => [entry.name, entry.blocked, entry.position]),
        expected.map((entry, index) => [entry.name, entry.blocked, index + 1]));
    }
  }
  const after = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  const expectedUsers = structuredClone(before.users);
  for (const [email, stage, amountCents] of [
    ['u5-0@example.test', 'fila_inicial', 500], ['u5-2@example.test', 'retroalimentacao', 1000],
    ['u10-0@example.test', 'fila_inicial', 1000], ['u10-2@example.test', 'retroalimentacao', 2000]
  ]) {
    const records = after.users[email].withdrawals;
    assert.equal(records.length, 1);
    assert.equal(records[0].origin, stage);
    assert.equal(records[0].amountCents, amountCents);
    assert.equal(records[0].status, 'pago');
    assert.ok(records[0].filaItemId);
    assert.ok(records[0].createdAt);
    expectedUsers[email].withdrawals = records;
  }
  assert.deepEqual(after.users, expectedUsers);
  const historyFor = async (email) => {
    const login = await fetch(`${client.url}/api/login`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    const response = await fetch(`${client.url}/api/withdrawals`,
      { headers: { Cookie: login.headers.get('set-cookie').split(';', 1)[0] } });
    assert.equal(response.status, 200);
    return (await response.json()).withdrawals;
  };
  const [{ id, createdAt }] = after.users['u5-2@example.test'].withdrawals;
  assert.deepEqual(await historyFor('u5-2@example.test'),
    [{ id, createdAt, origin: 'retroalimentacao', amountCents: 1000, status: 'pago' }]);
  assert.deepEqual(await historyFor('u5-1@example.test'), []);
  assert.equal((await fetch(`${client.url}/api/withdrawals`)).status, 401);
  assert.deepEqual(after.cashPurchaseEntries.slice(0, before.cashPurchaseEntries.length), before.cashPurchaseEntries);
  const exits = after.cashPurchaseEntries.slice(before.cashPurchaseEntries.length);
  assert.deepEqual(exits.map((entry) => entry.amount_cents), [500, 1000, 1000, 2000]);
  assert.equal(new Set(exits.map((entry) => entry.approval_ref)).size, 4);
  assert.ok(exits.every((entry) => entry.type === 'saida' && entry.approval_ref.startsWith('operational:')));
  await close();
  client = await start();
  assert.deepEqual(await overview(), queue);
});

test('saídas consideram vagas individuais e agrupadas e não ultrapassam o caixa', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-caixa-fila-'));
  const password = 'senha-de-teste';
  const salt = Buffer.alloc(16, 2);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  for (const [value, grouped, quantity] of [5, 10].flatMap((value) =>
    [false, true].flatMap((grouped) => [1, 2, 3].map((quantity) => [value, grouped, quantity])))) {
      const usersFilePath = path.join(directory, `${value}-${grouped}-${quantity}.json`);
      const email = 'owner@example.test';
      const state = createInitialState();
      state.balance = 12;
      state.positionPurchases = [{ id: 'purchase', status: 'aprovado', approvedAt: 1,
        unitValue: value, quantity, balanceCredited: false,
        ...(grouped ? value === 5 ? { consolidatedQueue: true } : { singleCycleSlot: true } : {}) }];
      await fs.writeFile(usersFilePath, JSON.stringify({
        cashHistoryInUsers: true, cashPurchaseEntries: [{ id: 'funding', type: 'entrada', amount_cents: 10000 }],
        users: {
          [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
          [email]: { email, name: 'Pessoa', state }
        }
      }));
      server = createServer({ usersFilePath, supabaseEnabled: false });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${server.address().port}`;
      const login = await fetch(`${url}/api/login`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: adminEmail, password }) });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';', 1)[0];
      const overview = async () => (await (await fetch(`${url}/api/admin/overview`,
        { headers: { Cookie: cookie } })).json()).operationalQueue;
      const move = async (entry) => fetch(`${url}/api/admin/operational-queue/move`, {
        method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: entry.id, stage: entry.stage, revision: entry.revision, amountCents: entry.accountedAmountCents })
      });
      let queue = await overview();
      const original = queue[0];
      assert.equal((await move(queue[0])).status, 200);
      queue = await overview();
      assert.equal((await move(queue.find((entry) => entry.stage === 'retro'))).status, 200);
      queue = await overview();
      const returned = queue.find((entry) => entry.id === original.id);
      assert.equal(returned.stage, 'initial');
      assert.equal(returned.blocked, false);
      assert.equal(returned.unitValue, value);
      assert.equal(returned.purchasedPositions, original.purchasedPositions);
      const perApproval = value * 100 * (grouped ? quantity : 1);
      const expectedExits = [perApproval, perApproval * 2];
      if (value === 5 && grouped) {
        assert.equal((await move(returned)).status, 200);
        const duplicate = await move(returned);
        assert.equal(duplicate.status, 200);
        assert.equal((await duplicate.json()).duplicate, true);
        expectedExits.push(perApproval);
      }
      const saved = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
      assert.deepEqual(saved.cashPurchaseEntries.slice(1).map((entry) => entry.amount_cents), expectedExits);
      assert.equal(saved.users[email].state.balance, 12);
      assert.deepEqual(saved.users[email].withdrawals.map((entry) => entry.amountCents), expectedExits);
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server = null;
  }
  const usersFilePath = path.join(directory, 'insufficient.json');
  const state = createInitialState();
  state.positionPurchases = [{ id: 'purchase', status: 'aprovado', approvedAt: 1,
    unitValue: 5, quantity: 1, balanceCredited: false }];
  await fs.writeFile(usersFilePath, JSON.stringify({
    cashHistoryInUsers: true, cashPurchaseEntries: [{ id: 'funding', type: 'entrada', amount_cents: 500 }],
    users: {
      [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
      'owner@example.test': { email: 'owner@example.test', name: 'Pessoa', state }
    }
  }));
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const overview = async () => (await (await fetch(`${url}/api/admin/overview`,
    { headers: { Cookie: cookie } })).json()).operationalQueue;
  const move = async (entry) => fetch(`${url}/api/admin/operational-queue/move`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: entry.id, stage: entry.stage, revision: entry.revision, amountCents: entry.accountedAmountCents })
  });
  assert.equal((await move((await overview())[0])).status, 200);
  const retro = (await overview())[0];
  assert.equal((await move(retro)).status, 409);
  assert.equal((await overview())[0].stage, 'retro');
  const saved = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(saved.cashPurchaseEntries.length, 2);
});

for (const stage of ['initial', 'retro']) test(`retry de resposta perdida sincroniza repasse ${stage} do Supabase sem duplicar`, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-fila-credit-retry-'));
  const password = 'senha-de-teste';
  const salt = Buffer.alloc(16, 8);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const ownerEmail = 'owner@example.test';
  const generation = randomUUID();
  const state = createInitialState();
  state.balance = 12;
  state.positionPurchases = [{ id: 'group', status: 'aprovado', approvedAt: 1,
    unitValue: 5, quantity: 2, consolidatedQueue: true, balanceCredited: false }];
  const admin = { email: adminEmail, name: 'ADM', role: 'admin', adminAccessProvisioned: true,
    passwordHash, state: createInitialState(), accountGeneration: randomUUID() };
  const owner = { email: ownerEmail, name: 'Pessoa', passwordHash, accountGeneration: generation, state };
  const rows = new Map([admin, owner].map((user) => [user.email,
    { email: user.email, name: user.name, user_data: structuredClone(user) }]));
  const positionId = randomUUID();
  let commits = 0;
  let calls = 0;
  const ok = (data) => new Response(JSON.stringify(data));
  const fetchImpl = async (input, options) => {
    const resource = new URL(input).pathname.split('/').pop();
    if (resource === 'amigos_usuarios') {
      if (options.method === 'GET') return ok([...rows.values()]);
      for (const row of JSON.parse(options.body)) rows.set(row.email, structuredClone(row));
      return new Response(null, { status: 204 });
    }
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(resource)) return ok([]);
    if (resource === 'amigos_fila_operacional_mover_com_repasse') {
      const body = JSON.parse(options.body);
      const amountCents = stage === 'initial' ? 1000 : 2000;
      assert.deepEqual(body, { p_id: positionId, p_revision: 0, p_stage: stage, p_expected_amount_cents: amountCents });
      calls++;
      if (commits === 0) {
        commits++;
        const saved = rows.get(ownerEmail);
        saved.user_data.state.operationalCreditVersion = randomUUID();
        saved.user_data.withdrawals = [{
          id: `operational-${positionId}-0`, approvalRef: `operational:${positionId}:0`,
          filaItemId: positionId, revision: 0,
          origin: stage === 'initial' ? 'fila_inicial' : 'retroalimentacao', amountCents, status: 'pago'
        }];
        throw new Error('Resposta perdida após o commit');
      }
      return ok({ duplicate: true, unitValue: 5, ownerEmail, accountGeneration: generation,
        state: rows.get(ownerEmail).user_data.state, withdrawals: rows.get(ownerEmail).user_data.withdrawals,
        withdrawal: rows.get(ownerEmail).user_data.withdrawals[0] });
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
  const login = async (email) => {
    const response = await fetch(`${base}/api/login`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  const adminCookie = await login(adminEmail);
  const ownerCookie = await login(ownerEmail);
  const move = () => fetch(`${base}/api/admin/operational-queue/move`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: positionId, revision: 0, stage, amountCents: stage === 'initial' ? 1000 : 2000 })
  });
  assert.equal((await move()).status, 503);
  assert.equal((await fetch(`${base}/api/state`, { headers: { Cookie: ownerCookie } })).status, 503);
  const other = await fetch(`${base}/api/admin/operational-queue/move`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: randomUUID(), revision: 0, stage: 'initial', amountCents: 500 })
  });
  assert.equal(other.status, 503);
  assert.equal(calls, 1);
  const retry = await move();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).duplicate, true);
  const refreshed = await fetch(`${base}/api/state`, { headers: { Cookie: ownerCookie } });
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json()).balance, 12);
  assert.equal(rows.get(ownerEmail).user_data.state.balance, 12);
  assert.equal(rows.get(ownerEmail).user_data.withdrawals.length, 1);
  assert.equal(commits, 1);
  assert.equal(calls, 2);
});

test('posição histórica com crédito anterior exige revisão sem movimentar ou pagar novamente', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-fila-credit-legacy-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-de-teste';
  const salt = Buffer.alloc(16, 9);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const ownerEmail = 'owner@example.test';
  const state = createInitialState();
  state.balance = 12;
  state.positionPurchases = [{ id: 'legacy', status: 'aprovado', approvedAt: 1,
    unitValue: 5, quantity: 1, balanceCredited: true }];
  await fs.writeFile(usersFilePath, JSON.stringify({
    cashHistoryInUsers: true, cashPurchaseEntries: [{ id: 'old', type: 'entrada', amount_cents: 5000 }],
    users: {
      [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
      [ownerEmail]: { email: ownerEmail, name: 'Pessoa', state }
    }
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: adminEmail, password }) });
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const overview = async () => (await (await fetch(`${base}/api/admin/overview`,
    { headers: { Cookie: cookie } })).json()).operationalQueue;
  const item = (await overview())[0];
  const before = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  const response = await fetch(`${base}/api/admin/operational-queue/move`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: item.id, revision: item.revision, stage: item.stage, amountCents: item.accountedAmountCents })
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'OPERATIONAL_CREDIT_REVIEW_REQUIRED');
  assert.equal((await overview())[0].stage, 'initial');
  const after = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(after.users[ownerEmail].state.balance, 12);
  assert.deepEqual(after.cashPurchaseEntries, before.cashPurchaseEntries);
});

test('sincronização mantém ordem, descarta origem excluída e distingue nova conta', () => {
  const store = { users: { 'x@example.test': { accountGeneration: 'old' } } };
  const source = (id, approvedAt) => ({ email: 'x@example.test', name: 'X', entryType: 'purchase',
    purchaseId: id, purchasePositionIndex: 0, approvedAt, purchasedPositions: 1 });
  const queues = { 5: [source('a', 1), source('b', 2)], 10: [] };
  let result = syncQueueMovements(store, queues);
  store.operationalQueue = result.state;
  const firstId = result.entries[0].id;
  result = syncQueueMovements(store, { 5: [queues[5][1]], 10: [] });
  store.operationalQueue = result.state;
  result = syncQueueMovements(store, { 5: [queues[5][0], source('c', 3), queues[5][1]], 10: [] });
  assert.deepEqual(result.entries.map((entry) => entry.purchaseId), ['b', 'a', 'c']);
  assert.equal(result.entries[1].id, firstId);
  store.operationalQueue = result.state;
  store.users['x@example.test'].accountGeneration = 'new';
  result = syncQueueMovements(store, queues);
  assert.notEqual(result.entries[0].id, firstId);
  assert.throws(() => syncQueueMovements({ ...store, operationalQueue: result.state },
    { 5: [], 10: [queues[5][0]] }), /Valor da origem/);
});

test('as duas telas separam as etapas sem remover posições bloqueadas', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
    new vm.Script(script, { filename: file });
    const start = html.indexOf('    function getActiveQueueEntries(');
    const end = html.indexOf('    function renderQueueList(', start);
    const functions = vm.runInNewContext(`${html.slice(start, end)}; ({ getQueueTabEntries })`,
      { queueTab: 'purchase' });
    const entries = [
      { name: 'Bloqueada', entryType: 'purchase', blocked: true },
      { name: 'Retro', entryType: 'reentry', blocked: true }
    ];
    assert.deepEqual(Array.from(functions.getQueueTabEntries(entries, 5, 'purchase'), (entry) => entry.name), ['Bloqueada']);
    assert.deepEqual(Array.from(functions.getQueueTabEntries(entries, 5, 'reentry'), (entry) => entry.name), ['Retro']);
  }
});

test('as duas telas habilitam somente o topo e atualizam depois da aprovação', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const start = html.indexOf('    function renderOperationalQueue(');
    const end = html.indexOf('    function renderAdminCycles(', start);
    assert.ok(start !== -1 && end !== -1);
    const element = () => ({
      children: [], append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute() {},
      addEventListener(_type, listener) { this.click = listener; }
    });
    const container = element();
    const requests = [];
    let refreshes = 0;
    let confirmed = true;
    const context = {
      currentAccountIsAdmin: true,
      window: { confirm: () => confirmed },
      document: {
        createElement: element,
        querySelector: () => container,
        querySelectorAll: () => container.children.flatMap((list) =>
          list.children.flatMap((item) => item.children.filter((child) => child.click)))
      },
      adminCyclesMessage: {}, console,
      request: async (route, options) => { requests.push([route, JSON.parse(options.body)]); },
      loadAdminCycles: async () => { refreshes++; }
    };
    const render = vm.runInNewContext(`let adminCyclesSaving = false, adminCyclesVersion = 0,
      adminCyclesLoading = false, adminCyclesApprovalNotice = '';
      ${html.slice(start, end)}; renderOperationalQueue`, context);
    const entries = [
      { id: 'one', name: 'Um', email: 'a@example.test', unitValue: 5, stage: 'initial', revision: 0, accountedAmountCents: 500 },
      { id: 'two', name: 'Dois', email: 'b@example.test', unitValue: 5, stage: 'initial', revision: 1, accountedAmountCents: 500 },
      { id: 'three', name: 'Três', email: 'c@example.test', unitValue: 5, stage: 'retro', revision: 2, accountedAmountCents: 1000 }
    ];
    render(entries, 5, []);
    const initialButtons = container.children[1].children.map((item) => item.children[1]);
    const retroButton = container.children[3].children[0].children[1];
    const deferButton = container.children[3].children[0].children[3];
    assert.equal(initialButtons[0].disabled, false);
    assert.equal(initialButtons[1].disabled, true);
    assert.equal(retroButton.disabled, false);
    confirmed = false;
    await initialButtons[0].click();
    assert.equal(requests.length, 0);
    await deferButton.click();
    assert.equal(requests[0][0], '/api/admin/operational-queue/defer');
    assert.deepEqual(requests[0][1], { id: 'three', revision: 2 });
    requests.length = 0;
    refreshes = 0;
    confirmed = true;
    await initialButtons[0].click();
    assert.equal(requests.length, 1);
    assert.equal(requests[0][0], '/api/admin/operational-queue/move');
    assert.deepEqual(requests[0][1], { id: 'one', revision: 0, stage: 'initial', amountCents: 500 });
    assert.equal(refreshes, 1);
    let failed = false;
    context.request = async (route, options) => {
      requests.push([route, JSON.parse(options.body)]);
      if (!failed) {
        failed = true;
        throw Object.assign(new Error('Resposta perdida'), { code: 'OPERATIONAL_QUEUE_UNAVAILABLE' });
      }
    };
    await initialButtons[0].click();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], requests[2]);
    assert.equal(refreshes, 2);
  }
});

test('repasse aparece somente para o primeiro de cada etapa no painel ADM', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const start = html.indexOf('    function renderOperationalQueue(');
    const end = html.indexOf('    async function approveOperationalQueue(', start);
    assert.ok(start !== -1 && end !== -1);
    function element() {
      return {
        children: [], style: {}, textContent: '',
        append(...children) { this.children.push(...children); },
        replaceChildren(...children) { this.children = children; },
        setAttribute() {},
        addEventListener(_type, listener) { this.click = listener; },
        focus() {}, select() {}, remove() {}
      };
    }
    const container = element();
    const body = element();
    let copied = '';
    let fallback = false;
    const context = {
      currentAccountIsAdmin: true, adminCyclesSaving: false, approveOperationalQueue() {},
      navigator: { clipboard: { writeText: async (value) => { copied = value; } } },
      document: {
        body, createElement: element, querySelector: () => container,
        execCommand: () => { fallback = true; copied = body.children.at(-1).value; return true; }
      },
      setTimeout() {}
    };
    const renderQueue = vm.runInNewContext(`${html.slice(start, end)}; renderOperationalQueue`, context);
    const render = (entries, amount, users) => renderQueue(entries.map((entry) => {
      const email = String(entry.email || '').trim().toLowerCase();
      const count = entry.purchasedPositions === undefined || entry.purchasedPositions === null || entry.purchasedPositions === ''
        ? entries.filter((other) => other.unitValue === entry.unitValue && other.stage === entry.stage &&
          String(other.email || '').trim().toLowerCase() === email).length
        : entry.purchasedPositions;
      return { ...entry, accountedAmountCents: entry.accountedAmountCents === undefined
        ? entry.unitValue * count * (entry.stage === 'retro' ? 200 : 100) : entry.accountedAmountCents };
    }), amount, users);
    const key1 = 'chave-muito-longa-1234567890-abcdefghijklmnopqrstuvwxyz@example.test';
    const users = [
      { email: 'first@example.test', pixKey: { value: key1 } },
      { email: 'second@example.test', pixKey: { value: 'segunda-chave' } },
      { email: 'retro@example.test', pixKey: { value: 'chave-retro' } }
    ];
    for (const amount of [5, 10, 15]) {
      const entries = [
        { email: 'FIRST@example.test', unitValue: amount, stage: 'initial' },
        { email: 'second@example.test', unitValue: amount, stage: 'initial' },
        { email: 'retro@example.test', unitValue: amount, stage: 'retro' },
        { email: 'second@example.test', unitValue: amount, stage: 'retro' }
      ];
      render(entries, amount, users);
      const initial = container.children[1].children;
      const retro = container.children[3].children;
      assert.equal(initial[0].children[2].children[0].textContent, `Chave Pix: ${key1}`);
      assert.equal(initial[0].children[2].children[3].textContent, `Valor a receber: R$ ${amount}`);
      assert.equal(retro[0].children[2].children[3].textContent, `Valor a receber: R$ ${amount * 2}`);
      assert.equal(initial[1].children.length, 2);
      assert.equal(retro[1].children.length, 2);
      const copyButton = initial[0].children[2].children[1];
      assert.equal(copyButton.textContent, 'Copiar');
      await copyButton.click();
      assert.equal(copied, key1);
      assert.equal(initial[0].children[2].children[2].textContent, ' Copiado');
      context.navigator.clipboard.writeText = async () => { throw new Error('Permissão negada'); };
      await copyButton.click();
      assert.equal(fallback, true);
      assert.equal(copied, key1);
      context.document.execCommand = () => false;
      await copyButton.click();
      assert.match(initial[0].children[2].children[2].textContent, /Não foi possível copiar/);
      context.document.execCommand = () => { fallback = true; copied = body.children.at(-1).value; return true; };
      context.navigator.clipboard.writeText = async (value) => { copied = value; };
      render(entries.slice(1), amount, users);
      assert.equal(container.children[1].children[0].children[2].children[0].textContent, 'Chave Pix: segunda-chave');
      render(entries.filter((entry) => entry.email !== 'retro@example.test'), amount, users);
      assert.equal(container.children[3].children[0].children[2].children[0].textContent, 'Chave Pix: segunda-chave');
      render(entries, amount, []);
      assert.equal(container.children[1].children[0].children[2].children[0].textContent, 'Chave Pix: Não cadastrada');
      assert.equal(container.children[1].children[0].children[2].children.length, 2);
      context.currentAccountIsAdmin = false;
      render(entries, amount, users);
      assert.equal(container.children.length, 0);
      context.currentAccountIsAdmin = true;
    }

    const row = (email, stage = 'initial', extra = {}) => ({ email, unitValue: 5, stage, ...extra });
    const displayedValue = (listIndex) => container.children[listIndex].children[0].children[2].children.at(-1).textContent;
    for (const quantity of [1, 2, 3]) {
      render([row('first@example.test', 'initial', { purchasedPositions: quantity }),
        row('retro@example.test', 'retro', { purchasedPositions: quantity })], 5, users);
      assert.equal(displayedValue(1), `Valor a receber: R$ ${5 * quantity}`);
      assert.equal(displayedValue(3), `Valor a receber: R$ ${10 * quantity}`);
      render([{ ...row('retro@example.test', 'retro', { purchasedPositions: quantity }), unitValue: 10 }], 10, users);
      assert.equal(displayedValue(3), `Valor a receber: R$ ${20 * quantity}`);
    }

    const withoutQuantity = [
      row(' FIRST@example.test '), row('second@example.test'), row('first@example.test'),
      row('first@example.test'), row('first@example.test', 'retro'),
      { ...row('first@example.test'), unitValue: 10 }
    ];
    for (const missing of [undefined, null, '']) {
      withoutQuantity[0].purchasedPositions = missing;
      render(withoutQuantity, 5, users);
      assert.equal(displayedValue(1), 'Valor a receber: R$ 15');
    }
    render(withoutQuantity.slice(1), 5, users);
    assert.equal(displayedValue(1), 'Valor a receber: R$ 5');
    assert.equal(container.children[1].children[0].children[2].children[0].textContent, 'Chave Pix: segunda-chave');
    assert.equal(container.children[1].children[1].children.length, 2);
    assert.throws(() => render([row('first@example.test', 'initial', { purchasedPositions: 0 })], 5, users),
      /Quantidade de posições da fila inicial inválida/);

    const retroWithoutQuantity = [
      row('first@example.test'),
      row(' RETRO@example.test ', 'retro'),
      row('second@example.test', 'retro'),
      row('retro@example.test', 'retro'),
      row('retro@example.test', 'retro'),
      row('retro@example.test'),
      { ...row('retro@example.test', 'retro'), unitValue: 10 }
    ];
    for (const missing of [undefined, null, '']) {
      retroWithoutQuantity[1].purchasedPositions = missing;
      render(retroWithoutQuantity, 5, users);
      assert.equal(displayedValue(1), 'Valor a receber: R$ 5');
      assert.equal(displayedValue(3), 'Valor a receber: R$ 30');
      assert.equal(container.children[3].children[1].children.length, 2);
    }
    render(retroWithoutQuantity.filter((entry) => entry.email.trim().toLowerCase() !== 'retro@example.test'), 5, users);
    assert.equal(displayedValue(3), 'Valor a receber: R$ 10');
    const newHead = container.children[3].children[0].children[2];
    assert.equal(newHead.children[0].textContent, 'Chave Pix: segunda-chave');
    assert.equal(newHead.children[1].textContent, 'Copiar');
    await newHead.children[1].click();
    assert.equal(copied, 'segunda-chave');
    assert.throws(() => render([row('retro@example.test', 'retro', { purchasedPositions: 0 })], 5, users),
      /Quantidade de posições da retroalimentação inválida/);
    render([row('first@example.test', 'initial', { purchasedPositions: 2, accountedAmountCents: 500 })], 5, users);
    const warning = container.children[1].children[0].children[2].children.at(-1).textContent;
    assert.match(warning, /Atenção: o valor contabilizado nesta aprovação será R\$\s*5,00, diferente do valor acima\./);
  }
});
