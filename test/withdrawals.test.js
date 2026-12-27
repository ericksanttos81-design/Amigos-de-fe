const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomBytes, scryptSync } = require('node:crypto');
const { createServer, createInitialState } = require('../server');

test('registra saque simulado com validação, idempotência e persistência', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-withdrawals-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const makeUser = (email, balance, pixKey) => {
    const state = createInitialState();
    state.balance = balance;
    return { name: email, email, passwordHash, state, ...(pixKey ? { pixKey } : {}) };
  };
  const adminEmail = 'ericksanttos81@gmail.com';
  const userEmail = 'user@example.com';
  const noPixEmail = 'sem-pix@example.com';
  const admin = makeUser(adminEmail, 0);
  admin.role = 'admin';
  admin.adminEmailVerified = true;
  await fs.writeFile(usersFilePath, JSON.stringify({
    users: {
      [adminEmail]: admin,
      [userEmail]: makeUser(userEmail, 150, { type: 'email', value: userEmail }),
      [noPixEmail]: makeUser(noPixEmail, 100)
    }
  }));
  let server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: true });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const url = () => `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const response = await fetch(`${url()}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  const submit = (cookie, amount, requestId) => fetch(`${url()}/api/withdrawals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ amount, requestId })
  });

  assert.equal((await submit(null, '30,00', 'unauthorized')).status, 401);
  const cookie = await login(userEmail);
  const noPixCookie = await login(noPixEmail);
  for (const amount of ['29,99', '100,01', '30,001', '-30', 'abc']) {
    assert.equal((await submit(cookie, amount, 'invalid')).status, 400);
  }
  assert.equal((await submit(cookie, '30', '')).status, 400);
  assert.equal((await (await submit(noPixCookie, '30', 'no-pix')).json()).code, 'WITHDRAWAL_PIX_REQUIRED');

  const [first, repeated] = await Promise.all([
    submit(cookie, '30,00', 'request-1'),
    submit(cookie, '30,00', 'request-1')
  ]);
  assert.deepEqual([first.status, repeated.status].sort(), [200, 201]);
  const recorded = (await first.json()).withdrawal;
  assert.equal(recorded.amount, 30);
  assert.equal(recorded.fee, 1.8);
  assert.equal(recorded.netAmount, 28.2);
  assert.equal(recorded.status, 'pendente');
  assert.equal(recorded.simulated, true);
  assert.equal((await submit(cookie, '31', 'request-1')).status, 409);

  const rounded = await submit(cookie, '30,09', 'request-2');
  assert.equal(rounded.status, 201);
  const roundedData = await rounded.json();
  assert.equal(roundedData.withdrawal.fee, 1.81);
  assert.equal(roundedData.withdrawal.netAmount, 28.28);
  assert.equal(roundedData.balance, 89.91);
  const competing = await Promise.all([
    submit(cookie, '60', 'request-3'),
    submit(cookie, '60', 'request-4')
  ]);
  assert.deepEqual(competing.map((response) => response.status).sort(), [201, 400]);
  assert.equal((await submit(cookie, '30', 'insufficient')).status, 400);

  const adminCookie = await login(adminEmail);
  const overviewResponse = await fetch(`${url()}/api/admin/overview`, { headers: { Cookie: adminCookie } });
  const overview = await overviewResponse.json();
  const user = overview.users.find((item) => item.email === userEmail);
  assert.equal(user.withdrawals.length, 3);
  assert.equal(user.withdrawals[0].status, 'pendente');

  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: true });
  await start();
  const restartedCookie = await login(userEmail);
  const stateResponse = await fetch(`${url()}/api/state`, { headers: { Cookie: restartedCookie } });
  assert.equal((await stateResponse.json()).balance, 29.91);
  assert.equal((await submit(restartedCookie, '30,00', 'request-1')).status, 200);
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(persisted.users[userEmail].withdrawals.length, 3);
});

test('bloqueia saques somente dos donos da primeira posição de cada retroalimentação', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-withdrawal-retro-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-de-teste';
  const salt = Buffer.alloc(16, 4);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const names = ['a', 'b', 'c'];
  const users = { [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true,
    passwordHash, state: createInitialState() } };
  for (const name of names) {
    const email = `${name}@example.test`;
    const state = createInitialState();
    state.balance = 100;
    state.cycleReentries = [];
    users[email] = { email, name, passwordHash, state, pixKey: { type: 'email', value: email } };
  }
  const addPosition = (name, value, time) => {
    const state = users[`${name}@example.test`].state;
    const sourceId = `source-${name}-${value}-${time}`;
    state.positionPurchases.push({ id: sourceId, unitValue: value, quantity: 1,
      status: 'aprovado', approvedAt: time, balanceCredited: false, cycleApprovals: [0], cycleDepartures: [0] });
    state.cycleReentries.push({
      id: `${name}-${value}-${time}`, sourceType: 'purchase', sourceId,
      sourcePositionIndex: 0, unitValue: value, quantity: 1, approvedAt: time, cycleApproved: false
    });
  };
  addPosition('a', 5, 1);
  addPosition('b', 5, 2);
  addPosition('a', 5, 3);
  addPosition('c', 10, 4);
  addPosition('a', 10, 5);
  await fs.writeFile(usersFilePath, JSON.stringify({ users, cashHistoryInUsers: true,
    cashPurchaseEntries: [{ id: 'existing', type: 'entrada', amount_cents: 100000 }] }));
  const server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const response = await fetch(`${baseUrl}/api/login`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  const admin = await login(adminEmail);
  const cookies = Object.fromEntries(await Promise.all(names.map(async (name) =>
    [name, await login(`${name}@example.test`)])));
  const status = async (name) => {
    const response = await fetch(`${baseUrl}/api/withdrawal-lock`, { headers: { Cookie: cookies[name] } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json()).blocked;
  };
  const submit = (name, id) => fetch(`${baseUrl}/api/withdrawals`, {
    method: 'POST', headers: { Cookie: cookies[name], 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: '30', requestId: id })
  });
  const queue = async () => (await (await fetch(`${baseUrl}/api/admin/overview`,
    { headers: { Cookie: admin } })).json()).operationalQueue;
  const move = async (entry, action = 'move') => fetch(`${baseUrl}/api/admin/operational-queue/${action}`, {
    method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: entry.id, stage: entry.stage, revision: entry.revision })
  });

  assert.deepEqual(await Promise.all(names.map(status)), [true, false, true]);
  const before = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  const blocked = await submit('a', 'blocked');
  assert.equal(blocked.status, 423);
  assert.equal((await blocked.json()).code, 'WITHDRAWAL_RETRO_BLOCKED');
  assert.equal((await submit('c', 'blocked-10')).status, 423);
  const after = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.deepEqual(after.users, before.users);
  assert.deepEqual(after.cashPurchaseEntries, before.cashPurchaseEntries);

  let head = (await queue()).find((entry) => entry.stage === 'retro' && entry.unitValue === 5 && entry.blocked);
  let moved = await move(head);
  assert.equal(moved.status, 200, await moved.text());
  assert.deepEqual(await Promise.all(names.map(status)), [false, true, true]);
  head = (await queue()).find((entry) => entry.stage === 'retro' && entry.unitValue === 5 && entry.blocked);
  assert.equal((await move(head, 'defer')).status, 200);
  assert.deepEqual(await Promise.all(names.map(status)), [true, false, true]);
  head = (await queue()).find((entry) => entry.stage === 'retro' && entry.unitValue === 5 && entry.blocked);
  moved = await move(head);
  assert.equal(moved.status, 200, await moved.text());
  assert.equal(await status('a'), false);
  assert.equal((await submit('a', 'allowed')).status, 201);
  assert.equal((await submit('a', 'allowed')).status, 200);
});

test('menu consulta novamente e impede abertura quando bloqueado ou indisponível', async () => {
  for (const filename of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', filename), 'utf8');
    const syncStart = html.indexOf('    async function syncWithdrawalMenu()');
    const code = html.slice(syncStart, html.indexOf('\n    }\n', syncStart) + '\n    }\n'.length);
    assert.ok(code.includes("request('/api/withdrawal-lock'"), filename);
    const button = { dataset: {}, setAttribute(name, value) { this[name] = value; } };
    const pending = [];
    const context = {
      withdrawalMenuButton: button, withdrawalEmail: 'a@example.test', withdrawalLockSequence: 0,
      request: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
      withdrawalScreen: { hidden: true },
      applyGlobalWithdrawalLock() {}, console: { error() {} }
    };
    const sync = vm.runInNewContext(`${code}\nsyncWithdrawalMenu`, context);
    const first = sync();
    assert.equal(button.disabled, true);
    pending.shift().resolve({ blocked: true, globalBlocked: false });
    assert.equal(await first, true);
    assert.equal(button.disabled, true);
    assert.match(button['aria-label'], /primeira da retroalimentação/);
    const stale = sync();
    const latest = sync();
    const older = pending.shift();
    pending.shift().resolve({ blocked: false, globalBlocked: false });
    assert.equal(await latest, false);
    older.resolve({ blocked: true, globalBlocked: false });
    assert.equal(await stale, null);
    assert.equal(button.disabled, false);
    const global = sync();
    pending.shift().resolve({ blocked: true, globalBlocked: true });
    assert.equal(await global, false);
    assert.equal(button.disabled, false);
    assert.match(button.title, /horário/);
    const failed = sync();
    pending.shift().reject(new Error('rede indisponível'));
    assert.equal(await failed, null);
    assert.equal(button.disabled, true);
    assert.match(button.title, /rede indisponível/);

    const openCode = html.slice(html.indexOf('    async function openWithdrawalScreen()'),
      html.indexOf("    withdrawalAmount.addEventListener('input'", html.indexOf('    async function openWithdrawalScreen()')));
    const screen = { hidden: true };
    let menuOpened = false;
    const openContext = {
      withdrawalEmail: 'a@example.test', withdrawalScreen: screen,
      withdrawalLockSequence: 0,
      setMenuOpen(value) { menuOpened = value; }
    };
    openContext.syncWithdrawalMenu = async () => { openContext.withdrawalLockSequence++; return true; };
    const open = vm.runInNewContext(`${openCode}\nopenWithdrawalScreen`, openContext);
    await open();
    assert.equal(screen.hidden, true);
    assert.equal(menuOpened, true);

    const lockStart = html.indexOf('    function applyGlobalWithdrawalLock(blocked)');
    const lockEnd = html.indexOf('    async function openWithdrawalScreen()', lockStart);
    const notice = { hidden: true };
    const ui = {
      withdrawalGlobalBlocked: false, withdrawalReady: true, withdrawalSending: false,
      withdrawalScreen: { hidden: false }, withdrawalAmount: { disabled: false },
      withdrawalSubmit: { disabled: false }, withdrawalMessage: { textContent: '' },
      document: { querySelector: () => notice },
      sessionStorage: { getItem: () => null }, withdrawalStorageKey: () => 'pending'
    };
    const applyLock = vm.runInNewContext(`${html.slice(lockStart, lockEnd)}\napplyGlobalWithdrawalLock`, ui);
    applyLock(true);
    assert.equal(notice.hidden, false);
    assert.equal(ui.withdrawalAmount.disabled, true);
    assert.equal(ui.withdrawalSubmit.disabled, true);
    applyLock(false);
    assert.equal(notice.hidden, true);
    assert.equal(ui.withdrawalAmount.disabled, false);
    assert.equal(ui.withdrawalSubmit.disabled, false);
  }
});

test('ADM bloqueia e desbloqueia saques com persistência e sem alterar saldo ou caixa', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-withdrawal-global-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const userEmail = 'user@example.com';
  const userState = createInitialState();
  userState.balance = 100;
  await fs.writeFile(usersFilePath, JSON.stringify({
    users: {
      [adminEmail]: { email: adminEmail, role: 'admin', adminEmailVerified: true, passwordHash, state: createInitialState() },
      [userEmail]: { email: userEmail, passwordHash, state: userState, pixKey: { type: 'email', value: userEmail } }
    }
  }));
  let server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: true });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const response = await fetch(`${url()}/api/login`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  const post = (route, cookie, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  let admin = await login(adminEmail);
  let user = await login(userEmail);
  assert.equal((await post('/api/admin/withdrawal-lock', user, { blocked: true })).status, 403);
  assert.equal((await post('/api/admin/withdrawal-lock', admin, { blocked: 'true' })).status, 400);
  assert.equal((await post('/api/admin/withdrawal-lock', admin, { blocked: true })).status, 200);
  assert.equal((await (await fetch(`${url()}/api/withdrawal-lock`, { headers: { Cookie: user } })).json()).globalBlocked, true);
  const blocked = await post('/api/withdrawals', user, { amount: '30', requestId: 'w-1' });
  assert.equal(blocked.status, 423);
  assert.deepEqual(await blocked.json(), { error: 'Saque recusado por não estar no horário correto.', code: 'WITHDRAWAL_SCHEDULE_BLOCKED' });
  let stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(stored.users[userEmail].state.balance, 100);
  assert.equal(stored.users[userEmail].withdrawals, undefined);
  assert.equal(stored.cashPurchaseEntries, undefined);
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: false });
  await start();
  admin = await login(adminEmail);
  user = await login(userEmail);
  assert.equal((await (await fetch(`${url()}/api/admin/withdrawal-lock`, { headers: { Cookie: admin } })).json()).blocked, true);
  const afterRestart = await post('/api/withdrawals', user, { amount: '30', requestId: 'w-1' });
  assert.equal(afterRestart.status, 423);
  assert.equal((await afterRestart.json()).error, 'Saque recusado por não estar no horário correto.');
  assert.equal((await post('/api/admin/withdrawal-lock', admin, { blocked: false })).status, 200);
  assert.equal((await (await fetch(`${url()}/api/withdrawal-lock`, { headers: { Cookie: user } })).json()).globalBlocked, false);
  assert.equal((await (await post('/api/withdrawals', user, { amount: '30', requestId: 'w-1' })).json()).code, 'SIMULATION_DISABLED');
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: true });
  await start();
  user = await login(userEmail);
  assert.equal((await post('/api/withdrawals', user, { amount: '30', requestId: 'w-1' })).status, 201);
  stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(stored.users[userEmail].state.balance, 70);
});

test('recupera confirmação perdida do saque salvo no Supabase sem repetir o débito', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-withdrawal-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const email = 'supabase@example.com';
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const pixKey = { type: 'email', value: email };
  const state = createInitialState();
  state.balance = 50;
  const row = { email, name: 'Pessoa', cpf: null, pix_key: pixKey,
    user_data: { email, name: 'Pessoa', role: 'user', passwordHash, pixKey, state } };
  const adminEmail = 'ericksanttos81@gmail.com';
  const adminRow = { email: adminEmail, name: 'ADM', cpf: null, pix_key: null,
    user_data: { email: adminEmail, role: 'admin', adminAccessProvisioned: true,
      passwordHash, state: createInitialState() } };
  let loseResponse = true;
  let queueUnavailable = false;
  let databaseBlocked = false;
  let scheduleBlocked = false;
  let globalBlocked = false;
  let configUnavailable = false;
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_fila_operacional_listar') {
      return queueUnavailable ? new Response('unavailable', { status: 503 }) : new Response('[]');
    }
    if (table === 'amigos_solicitar_saque_com_bloqueio_geral') {
      if (scheduleBlocked) return new Response(JSON.stringify({ error: 'WITHDRAWAL_SCHEDULE_BLOCKED' }));
      if (databaseBlocked) return new Response(JSON.stringify({ error: 'WITHDRAWAL_RETRO_BLOCKED' }));
      const body = JSON.parse(options.body);
      const records = row.user_data.withdrawals || [];
      const existing = records.find((item) => item.id === body.p_withdrawal.id);
      if (existing) {
        return new Response(JSON.stringify({ withdrawal: existing, balance: row.user_data.state.balance, withdrawals: records, duplicate: true }));
      }
      assert.equal(body.p_previous_balance, row.user_data.state.balance);
      row.user_data.state.balance -= body.p_withdrawal.amount;
      row.user_data.withdrawals = [...records, body.p_withdrawal];
      if (loseResponse) {
        loseResponse = false;
        throw new Error('Resposta de teste perdida após a gravação');
      }
      return new Response(JSON.stringify({ withdrawal: body.p_withdrawal, balance: row.user_data.state.balance, withdrawals: row.user_data.withdrawals, duplicate: false }));
    }
    if (table === 'amigos_usuarios' && options.method === 'GET') return new Response(JSON.stringify([row, adminRow]));
    if (table === 'amigos_configuracoes' && options.method === 'GET' &&
        new URL(input).searchParams.get('setting_name') === 'eq.withdrawal_lock') {
      return configUnavailable ? new Response('unavailable', { status: 503 })
        : new Response(JSON.stringify([{ setting_value: { blocked: globalBlocked } }]));
    }
    if (table === 'amigos_configuracoes' && options.method === 'POST') {
      const entries = JSON.parse(options.body);
      assert.equal(entries[0].setting_name, 'withdrawal_lock');
      globalBlocked = entries[0].setting_value.blocked;
      return new Response(null, { status: 204 });
    }
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') return new Response('[]');
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({ usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl, simulationEnabled: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const submit = (requestId = 'lost-response') => fetch(`${baseUrl}/api/withdrawals`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: '30,00', requestId })
  });
  const adminLogin = await fetch(`${baseUrl}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password })
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.headers.get('set-cookie').split(';', 1)[0];
  const setLock = (blocked) => fetch(`${baseUrl}/api/admin/withdrawal-lock`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ blocked })
  });
  assert.equal((await setLock(true)).status, 200);
  assert.equal(globalBlocked, true);
  assert.equal((await submit('global-blocked')).status, 423);
  assert.equal((await setLock(false)).status, 200);
  assert.equal(globalBlocked, false);
  configUnavailable = true;
  assert.equal((await submit('config-unavailable')).status, 503);
  assert.equal(row.user_data.state.balance, 50);
  configUnavailable = false;
  assert.equal((await submit()).status, 503);
  const retried = await submit();
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).balance, 20);
  assert.equal(row.user_data.withdrawals.length, 1);
  assert.equal(row.user_data.state.balance, 20);
  databaseBlocked = true;
  const concurrentlyBlocked = await submit('new-request');
  assert.equal(concurrentlyBlocked.status, 423);
  assert.equal((await concurrentlyBlocked.json()).code, 'WITHDRAWAL_RETRO_BLOCKED');
  assert.equal(row.user_data.withdrawals.length, 1);
  databaseBlocked = false;
  scheduleBlocked = true;
  const scheduleRace = await submit('schedule-race');
  assert.equal(scheduleRace.status, 423);
  assert.equal((await scheduleRace.json()).error, 'Saque recusado por não estar no horário correto.');
  assert.equal(row.user_data.state.balance, 20);
  queueUnavailable = true;
  assert.ok((await fetch(`${baseUrl}/api/withdrawal-lock`, { headers: { Cookie: cookie } })).status >= 500);
  assert.ok((await submit()).status >= 500);
  assert.equal(row.user_data.withdrawals.length, 1);
  assert.equal(row.user_data.state.balance, 20);
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(persisted.users[email].state.balance, 20);
});

test('ADM aprova e rejeita saques pendentes com a simulação desativada', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-withdrawal-decision-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const userEmail = 'user@example.com';
  const makeUser = (email, balance, extra = {}) => {
    const state = createInitialState();
    state.balance = balance;
    return { name: `Nome ${email}`, email, passwordHash, state, ...extra };
  };
  await fs.writeFile(usersFilePath, JSON.stringify({
    users: {
      [adminEmail]: makeUser(adminEmail, 0, { role: 'admin', adminEmailVerified: true }),
      [userEmail]: makeUser(userEmail, 120, {
        pixKey: { type: 'email', value: userEmail },
        withdrawals: [
          { id: 'w-1', amountCents: 3000, status: 'pendente', simulated: true },
          { id: 'w-2', amountCents: 5000, status: 'pendente', simulated: true }
        ]
      })
    }
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => (await fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password })
  })).headers.get('set-cookie').split(';', 1)[0];
  const userCookie = await login(userEmail);
  const adminCookie = await login(adminEmail);
  const post = (path_, cookie, body) => fetch(`${url}${path_}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body)
  });
  const decide = (cookie, id, decision) => post('/api/admin/withdrawals/decision', cookie, { email: userEmail, id, decision });

  assert.equal((await decide(userCookie, 'w-1', 'approve')).status, 403);
  assert.equal((await decide(adminCookie, 'nao-existe', 'approve')).status, 404);
  assert.equal((await decide(adminCookie, 'w-1', 'talvez')).status, 400);

  const approved = await decide(adminCookie, 'w-1', 'approve');
  assert.equal(approved.status, 200);
  assert.equal((await approved.json()).withdrawal.status, 'aprovado');
  assert.equal((await (await decide(adminCookie, 'w-1', 'approve')).json()).duplicate, true);
  assert.equal((await decide(adminCookie, 'w-1', 'reject')).status, 409);

  const rejected = await decide(adminCookie, 'w-2', 'reject');
  assert.equal((await rejected.json()).balance, 170);
  assert.equal((await decide(adminCookie, 'w-2', 'approve')).status, 409);

  const state = await (await fetch(`${url}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 170);
  const cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(cash.totalExitsCents, '3000');
  assert.equal(cash.entries.length, 1);
  assert.match(cash.entries[0].description, /^Saque — .*user@example\.com/);
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.deepEqual(persisted.users[userEmail].withdrawals.map((item) => item.status), ['aprovado', 'rejeitado']);
});

test('ADM edita a chave Pix e exclui contas comuns sem afetar o Caixa', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-user-admin-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const userEmail = 'user@example.com';
  const makeUser = (email, extra = {}) => ({
    name: `Nome ${email}`, email, passwordHash, state: { ...createInitialState(), balance: 100 },
    pixKey: { type: 'email', value: email }, ...extra
  });
  await fs.writeFile(usersFilePath, JSON.stringify({
    users: {
      [adminEmail]: makeUser(adminEmail, { role: 'admin', adminEmailVerified: true }),
      [userEmail]: makeUser(userEmail)
    },
    cashPurchaseEntries: [{ id: '00000000-0000-4000-8000-000000000001', type: 'entrada', amount_cents: 500,
      description: 'Histórico', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false, simulationEnabled: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = (email) => fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password })
  });
  const userCookie = (await login(userEmail)).headers.get('set-cookie').split(';', 1)[0];
  const adminCookie = (await login(adminEmail)).headers.get('set-cookie').split(';', 1)[0];
  const post = (route, cookie, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body)
  });

  const edit = { email: userEmail, pixKeyType: 'email', pixKey: 'Novo@Example.com' };
  assert.equal((await post('/api/admin/users/pix-key', userCookie, edit)).status, 403);
  assert.equal((await post('/api/admin/users/pix-key', adminCookie, { ...edit, pixKey: '  ' })).status, 400);
  assert.equal((await post('/api/admin/users/pix-key', adminCookie, { ...edit, pixKey: 'invalida' })).status, 400);
  assert.equal((await post('/api/admin/users/pix-key', adminCookie, edit)).status, 200);
  assert.equal((await post('/api/withdrawals', userCookie, { amount: '30', requestId: 'w-1' })).status, 201);
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(persisted.users[userEmail].pixKey.value, 'novo@example.com');
  assert.equal(persisted.users[userEmail].withdrawals[0].pixKey.value, 'novo@example.com');

  assert.equal((await post('/api/admin/users/delete', userCookie, { email: userEmail })).status, 403);
  assert.equal((await post('/api/admin/users/delete', adminCookie, { email: adminEmail })).status, 403);
  assert.equal((await post('/api/admin/users/delete', adminCookie, { email: 'nao@example.com' })).status, 404);
  assert.equal((await post('/api/admin/users/delete', adminCookie, { email: userEmail })).status, 200);
  assert.equal((await login(userEmail)).status, 401);
  assert.equal((await fetch(`${url}/api/state`, { headers: { Cookie: userCookie } })).status, 401);
  const overview = await (await fetch(`${url}/api/admin/overview`, { headers: { Cookie: adminCookie } })).json();
  assert.deepEqual(overview.users.map((item) => item.email), [adminEmail]);
  const cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(cash.totalEntriesCents, '500');
  assert.equal(JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users[userEmail], undefined);
});
