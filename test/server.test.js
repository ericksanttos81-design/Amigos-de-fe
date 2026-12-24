const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID, scryptSync } = require('node:crypto');
const {
  createInitialState,
  createServer: createServerWithOptions,
  continueSimulation,
  simulateReturn,
  startPosition
} = require('../server');

const createServer = (options = {}) => createServerWithOptions({
  ...options,
  supabaseEnabled: false
});

// O cadastro exige chave Pix; os testes que não tratam desse campo recebem uma chave padrão.
const nativeFetch = global.fetch;
global.fetch = (input, options = {}) => {
  if (String(input).endsWith('/api/register') && typeof options.body === 'string' &&
      !(options.headers && options.headers['X-Test-No-Pix-Default'])) {
    const body = JSON.parse(options.body);
    if (!('pixKey' in body)) {
      return nativeFetch(input, {
        ...options,
        body: JSON.stringify({ ...body, pixKeyType: 'email', pixKey: 'pix-padrao@example.com' })
      });
    }
  }
  return nativeFetch(input, options);
};

function cpfForTest(seed) {
  const base = String(seed).padStart(9, '0').slice(-9);
  const calculateDigit = (partial, initialWeight) => {
    const sum = [...partial].reduce(
      (total, digit, index) => total + Number(digit) * (initialWeight - index),
      0
    );
    const digit = (sum * 10) % 11;
    return digit === 10 ? 0 : digit;
  };
  const firstDigit = calculateDigit(base, 10);
  const secondDigit = calculateDigit(`${base}${firstDigit}`, 11);
  return `${base}${firstDigit}${secondDigit}`;
}

for (const storage of ['local', 'supabase']) {
  test(`exclusão de histórico processado preserva dados operacionais (${storage})`, async (context) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-purchase-history-'));
    const usersFilePath = path.join(directory, 'users.json');
    const password = 'senha-segura-123';
    const salt = randomBytes(16);
    const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
    const adminEmail = 'ericksanttos81@gmail.com';
    const ownerEmail = 'historico@example.com';
    const otherEmail = 'outra@example.com';
    const purchase = (id, status) => ({ id, status, date: '2026-01-01', unitValue: 5, quantity: 1, approvedAt: 1 });
    const account = (email, purchases) => ({
      name: email, email, passwordHash, accountGeneration: randomUUID(), referralCode: email,
      referrals: [], state: { ...createInitialState(), balance: 42, positionPurchases: purchases }
    });
    const initialUsers = {
      [adminEmail]: { ...account(adminEmail, []), role: 'admin', adminAccessProvisioned: true },
      [ownerEmail]: account(ownerEmail, [purchase('same-id', 'aprovado'), purchase('rejected', 'rejeitado'), purchase('pending', 'pendente')]),
      [otherEmail]: account(otherEmail, [purchase('same-id', 'aprovado')])
    };
    const rows = new Map(Object.entries(initialUsers).map(([email, user]) => [email, {
      email, name: user.name, user_data: structuredClone(user)
    }]));
    let conflict = false;
    let unavailable = false;
    const fetchImpl = async (input, options) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/amigos_usuarios') && options.method === 'GET') {
        const filter = url.searchParams.get('email');
        const selected = filter ? [rows.get(filter.slice(3))].filter(Boolean) : [...rows.values()];
        return new Response(JSON.stringify(selected), { status: 200 });
      }
      if (url.pathname.endsWith('/amigos_usuarios') && options.method === 'PATCH') {
        if (unavailable) return new Response('unavailable', { status: 503 });
        const email = url.searchParams.get('email').slice(3);
        const row = rows.get(email);
        const expected = JSON.parse(url.searchParams.get('user_data').slice(3));
        if (conflict || JSON.stringify(row.user_data) !== JSON.stringify(expected)) {
          return new Response('[]', { status: 200 });
        }
        row.user_data = JSON.parse(options.body).user_data;
        return new Response(JSON.stringify([{ email }]), { status: 200 });
      }
      if (url.pathname.endsWith('/rpc/amigos_caixa_resumo')) {
        return new Response(JSON.stringify({ totalEntriesCents: '0', totalExitsCents: '0' }), { status: 200 });
      }
      if (url.pathname.endsWith('/amigos_caixa_configuracao')) {
        return new Response(JSON.stringify([{ automatico: false }]), { status: 200 });
      }
      if (options.method === 'GET') return new Response('[]', { status: 200 });
      throw new Error(`Unexpected Supabase request: ${options.method} ${url.pathname}`);
    };
    await fs.writeFile(usersFilePath, JSON.stringify({ users: initialUsers }));
    const options = storage === 'local'
      ? { usersFilePath, supabaseEnabled: false }
      : { usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl };
    let server = createServerWithOptions(options);
    const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await start();
    context.after(async () => {
      if (server.listening) await close();
      await fs.rm(directory, { recursive: true, force: true });
    });
    const call = (route, method, cookie, body) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const login = async (email) => {
      const response = await call('/api/login', 'POST', null, { email, password });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';', 1)[0];
    };
    let admin = await login(adminEmail);
    const regular = await login(ownerEmail);
    const remove = (cookie, id, email = ownerEmail) =>
      call('/api/admin/purchases/history', 'DELETE', cookie, { email, id });
    const overview = async () => (await (await call('/api/admin/overview', 'GET', admin)).json());
    const before = await overview();
    assert.equal((await remove(null, 'same-id')).status, 401);
    assert.equal((await remove(regular, 'same-id')).status, 403);
    assert.equal((await remove(admin, '')).status, 400);
    assert.equal((await remove(admin, 'pending')).status, 404);
    assert.equal((await remove(admin, 'missing')).status, 404);
    if (storage === 'supabase') {
      conflict = true;
      assert.equal((await remove(admin, 'same-id')).status, 409);
      conflict = false;
      unavailable = true;
      assert.equal((await remove(admin, 'same-id')).status, 503);
      unavailable = false;
      assert.deepEqual(rows.get(ownerEmail).user_data, initialUsers[ownerEmail]);
    }
    assert.equal((await remove(admin, 'same-id')).status, 200);
    assert.equal((await remove(admin, 'same-id')).status, 404);
    let after = await overview();
    assert.deepEqual(after.queueList, before.queueList);
    assert.deepEqual(after.cycleQueueList, before.cycleQueueList);
    assert.deepEqual(after.users.find((item) => item.email === ownerEmail).positionSummary,
      before.users.find((item) => item.email === ownerEmail).positionSummary);
    assert.equal(after.users.find((item) => item.email === ownerEmail).purchases.find((item) => item.id === 'same-id').adminHistoryDeleted, true);
    assert.equal(after.users.find((item) => item.email === otherEmail).purchases[0].adminHistoryDeleted, false);
    const stored = storage === 'local'
      ? JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users
      : Object.fromEntries([...rows].map(([email, row]) => [email, row.user_data]));
    assert.deepEqual(stored[ownerEmail], { ...initialUsers[ownerEmail], deletedPurchaseHistoryIds: ['same-id'] });
    assert.deepEqual(stored[otherEmail], initialUsers[otherEmail]);
    assert.equal((await remove(admin, 'rejected')).status, 200);
    await close();
    server = createServerWithOptions(options);
    await start();
    admin = await login(adminEmail);
    after = await overview();
    assert.deepEqual(after.users.find((item) => item.email === ownerEmail).purchases.map((item) => item.adminHistoryDeleted), [true, true, false]);
  });
}

test('checkout persiste por modelo e quantidade sem registrar compra quando ausente', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-checkout-'));
  const usersFilePath = path.join(directory, 'users.json');
  let server = createServer({ usersFilePath, adminBootstrapPassword: 'Adm1n!234' });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const call = (route, cookie, body) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const register = async (email, cpf) => {
    const response = await call('/api/register', null, { name: 'Pessoa', email, cpf: cpfForTest(cpf), password: 'Adm1n!234' });
    assert.equal(response.status, 201);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  const admin = await register('ericksanttos81@gmail.com', 810);
  const user = await register('checkout@example.com', 811);
  const keys = ['5-1', '5-2', '5-3', '10-1', '10-2', '10-3'];
  const checkoutPlans = Object.fromEntries(keys.map((key) => [key, `https://checkout.example/${key}`]));
  assert.equal((await call('/api/admin/payment-plans', user, { checkoutPlans })).status, 403);
  for (const invalid of ['javascript:alert(1)', 'https://', 'ftp://example.com']) {
    assert.equal((await call('/api/admin/payment-plans', admin, {
      checkoutPlans: { ...checkoutPlans, '5-1': invalid }
    })).status, 400);
  }
  assert.equal((await call('/api/admin/payment-plans', admin, {
    checkoutPlans: { ...checkoutPlans, '5-1': '' }
  })).status, 200);
  const missing = await call('/api/positions', user, {
    amount: 1, positionValue: 5, confirmationId: 'missing', requireCheckout: true
  });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).code, 'CHECKOUT_NOT_CONFIGURED');
  const missingState = await (await call('/api/state', user)).json();
  assert.equal(missingState.positionPurchases.length, 0);
  assert.equal(missingState.positionPurchaseCooldownUntil, 0);
  assert.equal((await call('/api/admin/payment-plans', admin, { checkoutPlans })).status, 200);

  for (let index = 0; index < keys.length; index += 1) {
    const [unitValue, quantity] = keys[index].split('-').map(Number);
    const cookie = index === 0 ? user : await register(`checkout${index}@example.com`, 811 + index);
    const plan = await (await call(`/api/payment-plans/${unitValue * quantity}?unitValue=${unitValue}`, cookie)).json();
    assert.equal(plan.paymentPlan.checkout_url, checkoutPlans[keys[index]]);
    const body = { amount: quantity, positionValue: unitValue, confirmationId: `checkout-${index}`, requireCheckout: true };
    const beforePurchase = Date.now();
    const purchase = await call('/api/positions', cookie, body);
    const afterPurchase = Date.now();
    assert.equal(purchase.status, 201);
    const purchaseState = await purchase.json();
    assert.equal(purchaseState.checkout_url, checkoutPlans[keys[index]]);
    assert.ok(purchaseState.positionPurchaseCooldownStartedAt >= beforePurchase);
    assert.ok(purchaseState.positionPurchaseCooldownStartedAt <= afterPurchase);
    assert.equal(purchaseState.positionPurchaseCooldownUntil - purchaseState.positionPurchaseCooldownStartedAt, 120000);
    const duplicate = await call('/api/positions', cookie, body);
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).checkout_url, checkoutPlans[keys[index]]);
  }
  const lockedUser = await register('checkout-locked@example.com', 820);
  assert.equal((await call('/api/admin/position-locks', admin, { unitValue: 10, locked: true })).status, 200);
  const locked = await call('/api/positions', lockedUser, {
    amount: 2, positionValue: 10, confirmationId: 'locked', requireCheckout: true
  });
  assert.equal(locked.status, 423);
  assert.equal((await locked.json()).code, 'POSITION_LOCKED');
  await close();
  server = createServer({ usersFilePath });
  await start();
  const login = await call('/api/login', null, { email: 'checkout@example.com', password: 'Adm1n!234' });
  const restartedCookie = login.headers.get('set-cookie').split(';', 1)[0];
  for (const key of keys) {
    const [unitValue, quantity] = key.split('-').map(Number);
    const plan = await (await call(`/api/payment-plans/${unitValue * quantity}?unitValue=${unitValue}`, restartedCookie)).json();
    assert.equal(plan.paymentPlan.checkout_url, checkoutPlans[key]);
  }
});

test('WhatsApp de suporte exige ADM, valida e persiste após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-support-'));
  const usersFilePath = path.join(directory, 'users.json');
  let server = createServer({ usersFilePath, adminBootstrapPassword: 'Adm1n!234' });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const call = (route, cookie, body) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const register = async (email, cpf) => {
    const response = await call('/api/register', null, { name: 'Pessoa', email, cpf: cpfForTest(cpf), password: 'Adm1n!234' });
    assert.equal(response.status, 201);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  assert.deepEqual(await (await call('/api/support-whatsapp')).json(), { number: '' });
  const admin = await register('ericksanttos81@gmail.com', 601);
  const user = await register('support-user@example.com', 602);
  const route = '/api/admin/support-whatsapp';
  assert.equal((await call(route, null, { number: '5511999999999' })).status, 401);
  assert.equal((await call(route, user, { number: '5511999999999' })).status, 403);
  for (const number of ['', '123', '0551199999999', '5511999999999999', '5511abc99999999', 5511999999999, null]) {
    assert.equal((await call(route, admin, { number })).status, 400);
  }
  const saved = await call(route, admin, { number: '+55 (11) 99999-9999' });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { number: '5511999999999' });
  assert.deepEqual(await (await call('/api/support-whatsapp', user)).json(), { number: '5511999999999' });
  await close();
  server = createServer({ usersFilePath });
  await start();
  assert.deepEqual(await (await call('/api/support-whatsapp')).json(), { number: '5511999999999' });
});

test('registra indicações, mascara os dados e mantém o vínculo após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-referrals-'));
  const usersFilePath = path.join(directory, 'users.json');
  const salt = randomBytes(16);
  const password = 'senha-segura-123';
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  await fs.writeFile(usersFilePath, JSON.stringify({
    users: {
      'dono@example.com': { name: 'Dono Antigo', email: 'dono@example.com', passwordHash, state: createInitialState() },
      'outro@example.com': { name: 'Outro', email: 'outro@example.com', passwordHash, state: createInitialState() }
    }
  }));
  let server = createServer({ usersFilePath });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const baseUrl = () => `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const response = await fetch(`${baseUrl()}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  const referrals = (cookie) => fetch(`${baseUrl()}/api/referrals`, { headers: { Cookie: cookie } });
  assert.equal((await fetch(`${baseUrl()}/api/referrals`)).status, 401);
  const ownerCookie = await login('dono@example.com');
  const initial = await (await referrals(ownerCookie)).json();
  assert.deepEqual(initial.referrals, []);
  const code = new URL(initial.referralLink, baseUrl()).pathname.replace('/register/', '');
  assert.ok(code);
  const register = (email, cpf, referralCode) => fetch(`${baseUrl()}/api/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Leila Pereira', email, cpf: cpfForTest(cpf), password, referralCode })
  });
  const invalid = await register('invalido@example.com', 921, 'NAOEXISTE');
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'INVALID_REFERRAL');
  assert.equal((await register('invalido@example.com', 921, '')).status, 400);
  assert.equal((await register('leila@example.com', 922, code)).status, 201);
  assert.equal((await register('li@example.com', 923, code)).status, 201);
  const list = await (await referrals(ownerCookie)).json();
  assert.deepEqual(list.referrals, [
    { name: 'Le*** Per***', email: 'le***@***' },
    { name: 'Le*** Per***', email: 'l***@***' }
  ]);
  const otherCookie = await login('outro@example.com');
  assert.deepEqual((await (await referrals(otherCookie)).json()).referrals, []);
  await close();
  server = createServer({ usersFilePath });
  await start();
  const restartedCookie = await login('dono@example.com');
  assert.deepEqual(await (await referrals(restartedCookie)).json(), list);
});

test('exclusão pelo ADM permite recadastro limpo e preserva o Caixa', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-recadastro-'));
  const usersFilePath = path.join(directory, 'users.json');
  const adminEmail = 'ericksanttos81@gmail.com';
  const email = 'recadastro@example.com';
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  await fs.writeFile(usersFilePath, JSON.stringify({
    users: {
      [adminEmail]: {
        name: 'Administrador', email: adminEmail, passwordHash, role: 'admin', adminAccessProvisioned: true,
        referralCode: 'ADMIN', referrals: [{ email: 'RECADASTRO@example.com' }], state: createInitialState()
      }
    }
  }));
  let server = createServer({ usersFilePath, sendRecoveryEmail: null });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const post = (url, body, cookie) => fetch(`${base()}${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body)
  });
  const login = async (account) => {
    const response = await post('/api/login', { email: account, password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  let adminCookie = await login(adminEmail);
  const details = {
    name: 'Pessoa Exemplo', email, cpf: cpfForTest(251), phone: '11912345678', password,
    pixKeyType: 'cpf', pixKey: cpfForTest(251), referralCode: 'ADMIN'
  };
  const first = await post('/api/register', details);
  assert.equal(first.status, 201);
  const oldCookie = first.headers.get('set-cookie').split(';', 1)[0];
  const referral = await (await fetch(`${base()}/api/referrals`, { headers: { Cookie: oldCookie } })).json();
  const child = await post('/api/register', {
    name: 'Pessoa Indicada', email: 'indicada@example.com', cpf: cpfForTest(252), phone: details.phone,
    password, pixKeyType: 'cpf', pixKey: details.pixKey,
    referralCode: new URL(referral.referralLink, base()).pathname.replace('/register/', '')
  });
  assert.equal(child.status, 201);
  const submitted = await post('/api/positions', { amount: 1, positionValue: 5, confirmationId: 'old-purchase' }, oldCookie);
  assert.equal(submitted.status, 201);
  assert.equal((await post('/api/admin/purchases/old-purchase/status', { status: 'aprovado' }, adminCookie)).status, 200);
  const overview = await (await fetch(`${base()}/api/admin/overview`, { headers: { Cookie: adminCookie } })).json();
  const queueEntry = overview.queueList[5].find((item) => item.email === email);
  const cycle = await post('/api/admin/cycle-positions/approve', {
    email, purchaseId: queueEntry.purchaseId, positionIndex: 0, approvedAt: queueEntry.approvedAt
  }, adminCookie);
  assert.equal(cycle.status, 409);
  assert.equal((await (await fetch(`${base()}/api/state`, { headers: { Cookie: oldCookie } })).json()).balance, 0);
  const cashBefore = await (await fetch(`${base()}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.equal((await post('/api/forgot-password', { email })).status, 200);
  assert.equal((await post('/api/admin/users/delete', { email }, adminCookie)).status, 200);
  assert.equal((await fetch(`${base()}/api/state`, { headers: { Cookie: oldCookie } })).status, 401);
  const second = await post('/api/register', details);
  assert.equal(second.status, 201);
  assert.equal((await post('/api/forgot-password', { email })).status, 200);
  const newCookie = second.headers.get('set-cookie').split(';', 1)[0];
  const state = await (await fetch(`${base()}/api/state`, { headers: { Cookie: newCookie } })).json();
  assert.equal(state.balance, 0);
  assert.deepEqual(state.positions, []);
  assert.deepEqual(state.positionPurchases, []);
  const newReferrals = await (await fetch(`${base()}/api/referrals`, { headers: { Cookie: newCookie } })).json();
  assert.deepEqual(newReferrals.referrals, []);
  const cashAfter = await (await fetch(`${base()}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.deepEqual(cashAfter.entries, cashBefore.entries);
  const saved = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(saved.users['indicada@example.com'].referredBy, undefined);
  assert.deepEqual(saved.users[adminEmail].referrals, []);
  await close();
  server = createServer({ usersFilePath });
  await start();
  adminCookie = await login(adminEmail);
  const restartedCookie = await login(email);
  const restartedState = await (await fetch(`${base()}/api/state`, { headers: { Cookie: restartedCookie } })).json();
  assert.equal(restartedState.balance, 0);
  assert.deepEqual(restartedState.positionPurchases, []);
  const restartedCash = await (await fetch(`${base()}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.deepEqual(restartedCash.entries, cashBefore.entries);
});

test('exclusão no Supabase libera recadastro e não restaura usuários da cópia local antiga', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-delete-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const adminEmail = 'ericksanttos81@gmail.com';
  const email = 'supabase-recadastro@example.com';
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const admin = {
    name: 'Administrador', email: adminEmail, passwordHash, role: 'admin',
    adminAccessProvisioned: true, accountGeneration: '00000000-0000-4000-8000-000000000099',
    referralCode: 'ADMIN', referrals: [{ email }], state: createInitialState()
  };
  const rows = new Map([[adminEmail, { email: adminEmail, name: admin.name, cpf: null, pix_key: null, user_data: admin }]]);
  const deletedGenerations = new Set();
  const settings = new Map();
  const cash = [{ id: '00000000-0000-4000-8000-000000000001', type: 'entrada', amount_cents: 500,
    description: 'Histórico mantido', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }];
  let deletionAvailable = false;
  let deletionNotConfirmed = false;
  let loseDeleteResponse = false;
  let usersUnavailable = false;
  let beforeNextInsert;
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const table = url.pathname.split('/').pop();
    assert.equal(url.pathname.startsWith('/auth/'), false);
    if (table === 'amigos_usuarios' && options.method === 'GET') {
      if (usersUnavailable) return new Response('Banco indisponível', { status: 503 });
      return new Response(JSON.stringify([...rows.values()]), { headers: { 'Content-Type': 'application/json' } });
    }
    if (['amigos_configuracoes', 'amigos_pix_config'].includes(table) && options.method === 'GET') {
      const key = (url.searchParams.get('setting_name') || '').replace(/^eq\./, '');
      return new Response(JSON.stringify(settings.has(key) ? [{ setting_value: settings.get(key) }] : []));
    }
    if (table === 'amigos_usuarios' && options.method === 'POST') {
      const submitted = JSON.parse(options.body);
      if (!url.searchParams.has('on_conflict') && beforeNextInsert) {
        const insert = beforeNextInsert;
        beforeNextInsert = null;
        insert(submitted[0]);
      }
      for (const row of submitted) {
        const existing = rows.get(row.email);
        const referrer = rows.get(row.user_data.referredBy);
        if (row.user_data.referredByGeneration &&
            (!referrer || referrer.user_data.accountGeneration !== row.user_data.referredByGeneration)) {
          return new Response('O link de indicação não está mais disponível', { status: 400 });
        }
        if (deletedGenerations.has(row.user_data.accountGeneration) ||
            (existing && url.searchParams.has('on_conflict') &&
              existing.user_data.accountGeneration !== row.user_data.accountGeneration)) {
          return new Response('Conta excluída ou dados desatualizados', { status: 400 });
        }
        if (existing && ((row.user_data.referredBy &&
            row.user_data.referredBy !== existing.user_data.referredBy) ||
            (Array.isArray(row.user_data.referrals) && row.user_data.referrals.some((referral) =>
              !(existing.user_data.referrals || []).some((old) => JSON.stringify(old) === JSON.stringify(referral)))))) {
          return new Response('Referências de indicação desatualizadas', { status: 400 });
        }
        if (existing && !url.searchParams.has('on_conflict')) {
          return new Response('amigos_usuarios_pkey', { status: 409 });
        }
        if (row.cpf && [...rows.values()].some((existing) => existing.email !== row.email && existing.cpf === row.cpf)) {
          return new Response('amigos_usuarios_cpf_unique', { status: 409 });
        }
      }
      for (const row of submitted) rows.set(row.email, structuredClone(row));
      return new Response(null, { status: 201 });
    }
    if (table === 'amigos_excluir_conta' && options.method === 'POST') {
      if (!deletionAvailable) return new Response('Função não instalada', { status: 404 });
      if (deletionNotConfirmed) return new Response(JSON.stringify({ deleted: false }));
      const body = JSON.parse(options.body);
      const target = body.p_email;
      const existing = rows.get(target);
      if (existing && existing.user_data.accountGeneration !== body.p_generation) {
        return new Response('Conta alterada', { status: 409 });
      }
      const deleted = rows.delete(target);
      if (deleted) deletedGenerations.add(existing.user_data.accountGeneration);
      for (const row of rows.values()) {
        if (row.user_data.referredBy === target) {
          delete row.user_data.referredBy;
          delete row.user_data.referredByGeneration;
        }
        if (Array.isArray(row.user_data.referrals)) {
          row.user_data.referrals = row.user_data.referrals.filter((item) =>
            String(typeof item === 'string' ? item : item.email || '').trim().toLowerCase() !== target);
        }
      }
      settings.set('users_store_initialized', { initialized: true });
      if (loseDeleteResponse) {
        loseDeleteResponse = false;
        throw new Error('Resposta perdida após a exclusão no Supabase');
      }
      return new Response(JSON.stringify({ deleted }));
    }
    if (table === 'amigos_caixa_configuracao') return new Response(JSON.stringify([{ automatico: false }]));
    if (table === 'amigos_caixa_resumo') return new Response(JSON.stringify({ totalEntriesCents: '500', totalExitsCents: '0' }));
    if (table === 'amigos_caixa' && options.method === 'GET') return new Response(JSON.stringify(cash));
    throw new Error(`Chamada Supabase inesperada: ${options.method} ${url.pathname}`);
  };
  const options = { usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl };
  let server = createServerWithOptions(options);
  const otherServers = [];
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    for (const other of otherServers) {
      if (other.listening) await new Promise((resolve) => other.close(resolve));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const post = (url, body, cookie) => fetch(`${base()}${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body)
  });
  const login = async (account) => {
    const response = await post('/api/login', { email: account, password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  let adminCookie = await login(adminEmail);
  const details = {
    name: 'Pessoa Exemplo', email, cpf: cpfForTest(301), phone: '11912345678', password,
    pixKeyType: 'email', pixKey: email
  };
  assert.equal((await post('/api/register', details)).status, 201);
  assert.equal((await post('/api/register', {
    ...details, email: 'indicada-supabase@example.com', cpf: cpfForTest(303),
    referralCode: rows.get(email).user_data.referralCode
  })).status, 201);
  for (const name of ['other-users.json', 'stale-users.json']) {
    const other = createServerWithOptions({ ...options, usersFilePath: path.join(directory, name) });
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
    otherServers.push(other);
    await fetch(`http://127.0.0.1:${other.address().port}/api/session`);
  }
  const postOther = (other, route, body) => fetch(`http://127.0.0.1:${other.address().port}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const oldLogin = await postOther(otherServers[1], '/api/login', { email, password });
  assert.equal(oldLogin.status, 200);
  const oldCookie = oldLogin.headers.get('set-cookie').split(';', 1)[0];
  const staleLocal = await fs.readFile(usersFilePath, 'utf8');
  const failed = await post('/api/admin/users/delete', { email }, adminCookie);
  assert.equal(failed.status, 503);
  assert.equal(rows.has(email), true);
  assert.equal((await post('/api/register', details)).status, 409);
  deletionAvailable = true;
  deletionNotConfirmed = true;
  const notConfirmed = await post('/api/admin/users/delete', { email }, adminCookie);
  assert.equal(notConfirmed.status, 503);
  assert.equal((await notConfirmed.json()).error, 'O Supabase não confirmou a exclusão. Sincronize as contas e tente novamente.');
  assert.equal(rows.has(email), true);
  assert.equal((await login(email)).startsWith('sid='), true);
  deletionNotConfirmed = false;
  assert.equal((await post('/api/admin/users/delete', { email }, adminCookie)).status, 200);
  assert.equal(rows.has(email), false);
  const registered = await postOther(otherServers[0], '/api/register', details);
  assert.equal(registered.status, 201);
  const duplicateEmail = await post('/api/register', { ...details, cpf: cpfForTest(302) });
  assert.equal(duplicateEmail.status, 409);
  assert.equal((await duplicateEmail.json()).error, 'E-mail já cadastrado.');
  const duplicateCpf = await post('/api/register', { ...details, email: 'outro@example.com' });
  assert.equal(duplicateCpf.status, 409);
  assert.equal((await duplicateCpf.json()).error, 'CPF já cadastrado.');
  beforeNextInsert = (row) => {
    rows.set(row.email, { ...structuredClone(row),
      user_data: { ...structuredClone(row.user_data), accountGeneration: randomUUID() } });
  };
  const racedEmail = await post('/api/register', { ...details, email: 'concorrente@example.com', cpf: cpfForTest(304) });
  assert.equal(racedEmail.status, 409);
  assert.equal((await racedEmail.json()).error, 'E-mail já cadastrado.');
  beforeNextInsert = (row) => {
    const externalEmail = 'externo@example.com';
    rows.set(externalEmail, { ...structuredClone(row), email: externalEmail,
      user_data: { ...structuredClone(row.user_data), email: externalEmail, accountGeneration: randomUUID() } });
  };
  const racedCpf = await post('/api/register', { ...details, email: 'cpf-concorrente@example.com', cpf: cpfForTest(305) });
  assert.equal(racedCpf.status, 409);
  assert.equal((await racedCpf.json()).error, 'CPF já cadastrado.');
  assert.equal(rows.has('cpf-concorrente@example.com'), false);
  usersUnavailable = true;
  const unavailable = await post('/api/register', { ...details, email: 'indisponivel@example.com', cpf: cpfForTest(306) });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).code, 'USER_STORE_UNAVAILABLE');
  assert.equal(rows.has('indisponivel@example.com'), false);
  usersUnavailable = false;
  const userCookie = registered.headers.get('set-cookie').split(';', 1)[0];
  const otherBase = `http://127.0.0.1:${otherServers[0].address().port}`;
  const state = await (await fetch(`${otherBase}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 0);
  assert.deepEqual(state.positionPurchases, []);
  const newGeneration = rows.get(email).user_data.accountGeneration;
  const staleBase = `http://127.0.0.1:${otherServers[1].address().port}`;
  const staleWrite = await fetch(`${staleBase}/api/state`, { headers: { Cookie: oldCookie } });
  assert.ok(staleWrite.status >= 400);
  assert.equal(rows.get(email).user_data.accountGeneration, newGeneration);
  assert.equal((await (await fetch(`${staleBase}/api/session`, { headers: { Cookie: oldCookie } })).json()).authenticated, false);
  const staleAdminLogin = await postOther(otherServers[1], '/api/login', { email: adminEmail, password });
  const staleAdminCookie = staleAdminLogin.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await fetch(`${staleBase}/api/state`, { headers: { Cookie: staleAdminCookie } })).status, 200);
  assert.equal(rows.get('indicada-supabase@example.com').user_data.referredBy, undefined);
  assert.equal(rows.get('indicada-supabase@example.com').user_data.referredByGeneration, undefined);
  assert.deepEqual(rows.get(adminEmail).user_data.referrals, []);
  const cashAfter = await (await fetch(`${base()}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.deepEqual(cashAfter.entries, cash);
  loseDeleteResponse = true;
  assert.equal((await post('/api/admin/users/delete', { email }, adminCookie)).status, 503);
  assert.equal(rows.has(email), false);
  await close();
  server = createServerWithOptions(options);
  await start();
  adminCookie = await login(adminEmail);
  assert.equal((await post('/api/register', details)).status, 201);
  assert.equal((await login(email)).startsWith('sid='), true);
  assert.deepEqual((await (await fetch(`${base()}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json()).entries, cash);
  await close();
  rows.clear();
  await fs.writeFile(usersFilePath, staleLocal);
  server = createServerWithOptions(options);
  await start();
  assert.deepEqual(await (await fetch(`${base()}/api/session`)).json(), { authenticated: false });
  assert.equal(rows.size, 0);
});

test('cadastros simultâneos não sobrescrevem uma conta com o mesmo e-mail', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-registration-race-'));
  const usersFilePath = path.join(directory, 'users.json');
  const server = createServer({ usersFilePath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const register = (cpf) => fetch(`http://127.0.0.1:${server.address().port}/api/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pessoa Exemplo', email: 'concorrente@example.com', cpf, password: 'senha-segura-123' })
  });
  const responses = await Promise.all([register(cpfForTest(401)), register(cpfForTest(402))]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const saved = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(Object.keys(saved.users).length, 1);
});

test('bônus de indicação respeita a primeira compra, a chave e a ativação do indicador', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-bonus-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const purchase = (id, status = 'pendente', unitValue = 5, quantity = 1) => ({
    id, date: '2026-01-01', unitValue, quantity, status,
    ...(status === 'aprovado' ? { approvedAt: 1, balanceCredited: false } : {})
  });
  const account = (email, purchases, referredBy) => ({
    name: email, email, passwordHash, referredBy,
    state: { ...createInitialState(), positionPurchases: purchases }
  });
  const active = 'active@example.com';
  const inactive = 'inactive@example.com';
  const users = {
    'ericksanttos81@gmail.com': {
      ...account('ericksanttos81@gmail.com', []), role: 'admin', adminAccessProvisioned: true
    },
    [active]: account(active, [purchase('active', 'aprovado'), purchase('active-five', 'aprovado', 5, 2)]),
    [inactive]: account(inactive, [purchase('inactive')]),
    'legacy-owner@example.com': account('legacy-owner@example.com', [purchase('legacy-own', 'rejeitado')]),
    'off@example.com': account('off@example.com', [purchase('off1'), purchase('off2')], active),
    'blocked@example.com': account('blocked@example.com', [purchase('blocked1'), purchase('blocked2')], inactive),
    'eligible@example.com': account('eligible@example.com', [purchase('yes1', 'pendente', 10, 3), purchase('yes2')], active),
    'legacy-child@example.com': account('legacy-child@example.com', [purchase('legacy-yes')], 'legacy-owner@example.com'),
    'legacy-used@example.com': account('legacy-used@example.com', [purchase('legacy-before', 'rejeitado'), purchase('legacy-new')], active)
  };
  const cashPurchaseEntries = ['legacy-own', 'legacy-before'].map((purchase_id) => ({
    id: purchase_id, type: 'entrada', amount_cents: 500, description: 'Compra anterior',
    purchase_id, occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z'
  }));
  await fs.writeFile(usersFilePath, JSON.stringify({ users, cashPurchaseEntries }));
  let server = createServer({ usersFilePath });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const response = await fetch(`${base()}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password })
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  let adminCookie = await login('ericksanttos81@gmail.com');
  const call = (url, body, cookie = adminCookie) => fetch(`${base()}${url}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const toggle = (enabled) => call('/api/admin/referral-bonus', { enabled });
  const approve = (id, status = 'aprovado') => call(`/api/admin/purchases/${id}/status`, { status });
  assert.deepEqual(await (await call('/api/admin/referral-bonus')).json(), { enabled: false });
  const regularCookie = await login(active);
  assert.equal((await call('/api/admin/referral-bonus', { enabled: true }, regularCookie)).status, 403);
  assert.equal((await approve('off1')).status, 200);
  assert.equal((await toggle(true)).status, 200);
  assert.equal((await approve('off2')).status, 200);
  assert.equal((await approve('blocked1')).status, 200);
  assert.equal((await approve('inactive')).status, 200);
  assert.equal((await approve('blocked2')).status, 200);
  assert.equal((await approve('active', 'rejeitado')).status, 200);
  assert.equal((await approve('yes1')).status, 200);
  assert.equal((await approve('yes1')).status, 200);
  assert.equal((await approve('yes2')).status, 200);
  assert.equal((await approve('legacy-yes')).status, 200);
  assert.equal((await approve('legacy-new')).status, 200);
  let stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  let bonuses = stored.users[active].state.positionPurchases.filter((item) => item.source === 'referral_bonus');
  assert.equal(bonuses.length, 1);
  assert.equal(bonuses[0].unitValue, 5);
  assert.equal(bonuses[0].quantity, 1);
  assert.equal(bonuses[0].referredUserId, 'eligible@example.com');
  assert.equal(stored.users[inactive].state.positionPurchases.filter((item) => item.source === 'referral_bonus').length, 0);
  assert.equal(stored.users['legacy-owner@example.com'].state.positionPurchases.filter((item) => item.source === 'referral_bonus').length, 0);
  const cash = await (await call('/api/admin/cash')).json();
  assert.equal(cash.totalEntriesCents, '8000');
  assert.equal(cash.totalExitsCents, '0');
  const overview = await (await call('/api/admin/overview')).json();
  assert.equal(overview.queueList[5].filter((entry) => entry.purchaseId === bonuses[0].id).length, 1);
  assert.equal(overview.users.find((user) => user.email === active).purchases.some((item) => item.id === bonuses[0].id), false);
  const cycle = await call('/api/admin/cycle-positions/approve', {
    email: active, purchaseId: bonuses[0].id, positionIndex: 0, approvedAt: bonuses[0].approvedAt
  });
  assert.equal(cycle.status, 200);
  assert.equal((await cycle.json()).balance, 5);
  await close();
  server = createServer({ usersFilePath });
  await start();
  adminCookie = await login('ericksanttos81@gmail.com');
  assert.deepEqual(await (await call('/api/admin/referral-bonus')).json(), { enabled: true });
  stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  bonuses = stored.users[active].state.positionPurchases.filter((item) => item.source === 'referral_bonus');
  assert.equal(bonuses.length, 1);
  assert.deepEqual(bonuses[0].cycleApprovals, [0]);
});

test('cada indicado gera no máximo uma vaga automática de R$ 5 em qualquer plano', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-referral-queue-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const account = (email, purchases, referredBy) => ({
    name: email, email, passwordHash, accountGeneration: `account-${email}`, referredBy,
    state: { ...createInitialState(), positionPurchases: purchases }
  });
  const referrer = 'referrer@example.com';
  const users = {
    'ericksanttos81@gmail.com': {
      ...account('ericksanttos81@gmail.com', []), role: 'admin', adminAccessProvisioned: true
    },
    [referrer]: account(referrer, [
      { id: 'ref-own', unitValue: 10, quantity: 3, status: 'aprovado', approvedAt: 1, balanceCredited: false },
      { id: 'already-bonused', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 2,
        balanceCredited: false, source: 'referral_bonus', referredUserId: 'account-duplicate@example.com' }
    ]),
    'duplicate@example.com': account('duplicate@example.com', [
      { id: 'duplicate-first', unitValue: 5, quantity: 1, status: 'pendente' }
    ], referrer),
    'bonus-only@example.com': account('bonus-only@example.com', [
      { id: 'bonus-only', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1,
        balanceCredited: false, source: 'referral_bonus' }
    ]),
    'invalid-quantity@example.com': account('invalid-quantity@example.com', [
      { id: 'invalid-active', unitValue: 10, quantity: 6, status: 'aprovado', approvedAt: 1, balanceCredited: false }
    ]),
    'bonus-child@example.com': account('bonus-child@example.com', [
      { id: 'bonus-child-first', unitValue: 5, quantity: 1, status: 'pendente' }
    ], 'bonus-only@example.com'),
    'invalid-child@example.com': account('invalid-child@example.com', [
      { id: 'invalid-child-first', unitValue: 5, quantity: 1, status: 'pendente' }
    ], 'invalid-quantity@example.com')
  };
  for (const unitValue of [5, 10]) {
    for (const quantity of [1, 2, 3]) {
      const email = `child-${unitValue}-${quantity}@example.com`;
      users[email] = account(email, [{
        id: `buy-${unitValue}-${quantity}`, unitValue, quantity, status: 'pendente'
      }], referrer);
    }
  }
  await fs.writeFile(usersFilePath, JSON.stringify({ users, referralBonusEnabled: true }));
  let server = createServer({ usersFilePath });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const login = async () => {
    const response = await fetch(`${base()}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ericksanttos81@gmail.com', password })
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  let cookie = await login();
  const approve = (id, status = 'aprovado') => fetch(`${base()}/api/admin/purchases/${id}/status`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ status })
  });
  assert.equal((await approve('duplicate-first')).status, 200);
  assert.equal((await approve('bonus-child-first')).status, 200);
  assert.equal((await approve('invalid-child-first')).status, 200);
  for (const unitValue of [5, 10]) {
    for (const quantity of [1, 2, 3]) {
      const responses = await Promise.all([
        approve(`buy-${unitValue}-${quantity}`),
        approve(`buy-${unitValue}-${quantity}`)
      ]);
      assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    }
  }
  assert.equal((await approve('buy-5-1', 'rejeitado')).status, 200);
  assert.equal((await approve('buy-5-1')).status, 200);
  let saved = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(saved.users['bonus-only@example.com'].state.positionPurchases.length, 1);
  assert.equal(saved.users['invalid-quantity@example.com'].state.positionPurchases.length, 1);
  let bonuses = saved.users[referrer].state.positionPurchases.filter((item) => item.source === 'referral_bonus');
  assert.equal(bonuses.length, 7);
  assert.equal(new Set(bonuses.map((item) => item.referredUserId)).size, 7);
  assert.ok(bonuses.every((item) => item.unitValue === 5 && item.quantity === 1 && item.status === 'aprovado'));
  assert.equal((await approve(bonuses[1].id)).status, 400);
  const overview = await (await fetch(`${base()}/api/admin/overview`, { headers: { Cookie: cookie } })).json();
  const referrerOverview = overview.users.find((item) => item.email === referrer);
  for (const bonus of bonuses) {
    assert.equal(overview.queueList[5].filter((entry) => entry.purchaseId === bonus.id).length, 1);
    assert.equal(referrerOverview.purchases.some((item) => item.id === bonus.id), false);
  }
  await close();
  server = createServer({ usersFilePath });
  await start();
  cookie = await login();
  assert.equal((await approve('buy-10-3')).status, 200);
  saved = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  bonuses = saved.users[referrer].state.positionPurchases.filter((item) => item.source === 'referral_bonus');
  assert.equal(bonuses.length, 7);
});

test('aprovação Supabase incorpora vaga única de indicação e mantém idempotência após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-referral-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const account = (email, purchases, referredBy) => ({
    name: email, email, passwordHash, accountGeneration: `account-${email}`, referralCode: email, referredBy,
    state: { ...createInitialState(), positionPurchases: purchases }
  });
  const adminEmail = 'ericksanttos81@gmail.com';
  const referrerEmail = 'referrer@example.com';
  const childEmail = 'child@example.com';
  const users = {
    [adminEmail]: { ...account(adminEmail, []), role: 'admin', adminAccessProvisioned: true },
    [referrerEmail]: account(referrerEmail, [
      { id: 'ref-own', unitValue: 10, quantity: 2, status: 'aprovado', approvedAt: 1, balanceCredited: false }
    ]),
    [childEmail]: account(childEmail, [
      { id: 'child-first', unitValue: 5, quantity: 3, status: 'pendente', queueOrigin: 'initial' }
    ], referrerEmail)
  };
  const rows = new Map(Object.entries(users).map(([email, user]) => [email, {
    email, name: user.name, cpf: null, pix_key: null, user_data: structuredClone(user)
  }]));
  let rpcCalls = 0;
  let migrationInstalled = false;
  const reply = (value) => new Response(JSON.stringify(value), { status: 200 });
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_usuarios' && options.method === 'GET') return reply([...rows.values()]);
    if (['amigos_pix_config', 'amigos_configuracoes', 'amigos_caixa'].includes(table) && options.method === 'GET') return reply([]);
    if (table === 'amigos_caixa_configuracao' && options.method === 'GET') return reply([{ automatico: false }]);
    if (table === 'amigos_caixa_resumo' && options.method === 'POST') return reply({ totalEntriesCents: '0', totalExitsCents: '0' });
    if (table === 'amigos_regra_compra_consolidada' && options.method === 'POST') {
      return migrationInstalled ? reply(true) : new Response('{}', { status: 404 });
    }
    if (table === 'amigos_regra_fila_inicial_manual' && options.method === 'POST') {
      return migrationInstalled ? reply(true) : new Response('{}', { status: 404 });
    }
    if (table === 'amigos_regra_etapa3_checkout' && options.method === 'POST') return reply(migrationInstalled);
    if (table === 'amigos_aprovar_compra_com_indicacao' && options.method === 'POST') {
      rpcCalls += 1;
      const body = JSON.parse(options.body);
      assert.equal(body.p_email, childEmail);
      const purchase = rows.get(childEmail).user_data.state.positionPurchases[0];
      assert.equal(purchase.status, body.p_previous_status);
      Object.assign(purchase, { status: 'aprovado', approvedAt: body.p_approved_at, balanceCredited: false, referralFirstActivation: true, consolidatedQueue: true });
      const bonus = {
        id: body.p_bonus_id, date: '2026-01-01', unitValue: 5, quantity: 1, status: 'aprovado',
        balanceCredited: false, approvedAt: body.p_approved_at + 1, source: 'referral_bonus',
        referredUserId: users[childEmail].accountGeneration
      };
      rows.get(referrerEmail).user_data.state.positionPurchases.push(bonus);
      return reply({ block: null, clearNextCycle: false, referralHandled: true, referrerEmail, bonus });
    }
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const options = { usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl };
  let server = createServerWithOptions(options);
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const login = async () => {
    const response = await fetch(`${base()}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: adminEmail, password })
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  let cookie = await login();
  const approve = () => fetch(`${base()}/api/admin/purchases/child-first/status`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'aprovado' })
  });
  assert.equal((await approve()).status, 503);
  assert.equal(rpcCalls, 0);
  assert.equal(rows.get(childEmail).user_data.state.positionPurchases[0].status, 'pendente');
  migrationInstalled = true;
  assert.equal((await approve()).status, 200);
  assert.equal((await approve()).status, 200);
  assert.equal(rows.get(childEmail).user_data.state.positionPurchases[0].queueOrigin, 'initial');
  let overview = await (await fetch(`${base()}/api/admin/overview`, { headers: { Cookie: cookie } })).json();
  const bonus = rows.get(referrerEmail).user_data.state.positionPurchases.find((item) => item.source === 'referral_bonus');
  assert.equal(overview.queueList[5].filter((item) => item.purchaseId === bonus.id).length, 1);
  await close();
  server = createServerWithOptions(options);
  await start();
  cookie = await login();
  assert.equal((await approve()).status, 200);
  overview = await (await fetch(`${base()}/api/admin/overview`, { headers: { Cookie: cookie } })).json();
  assert.equal(overview.queueList[5].filter((item) => item.purchaseId === bonus.id).length, 1);
  assert.equal(rpcCalls, 1);
});

test('serve o logótipo Amigos de Fé como PNG', async (context) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/assets/amigos-de-fe.png`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(
    Buffer.from(await response.arrayBuffer()),
    await fs.readFile(path.join(__dirname, '..', 'public', 'assets', 'amigos-de-fe.png'))
  );
});

test('simula 5 créditos, posição automática e saldo final de 15 créditos', () => {
  const state = createInitialState(new Date(2026, 0, 5, 12));
  const first = startPosition(state, new Date(2026, 0, 5, 12));

  const firstReturn = simulateReturn(state, first.id);
  assert.equal(state.balance, 5);
  assert.equal(first.status, 'completed');
  assert.equal(firstReturn.recycledPosition.stage, 'recycled');
  assert.equal(firstReturn.recycledPosition.status, 'active');

  simulateReturn(state, firstReturn.recycledPosition.id);
  assert.equal(state.balance, 15);
  assert.equal(state.needsNextCycle, true);
  assert.equal(state.positions[1].status, 'completed');

  const next = continueSimulation(state, new Date(2026, 0, 5, 12));
  assert.equal(next.stage, 'initial');
  assert.equal(state.needsNextCycle, false);
});

test('exige a etapa pendente antes de iniciar outro ciclo', () => {
  const state = createInitialState(new Date(2026, 0, 5, 12));
  const first = startPosition(state, new Date(2026, 0, 5, 12));
  const { recycledPosition } = simulateReturn(state, first.id);
  simulateReturn(state, recycledPosition.id);

  assert.throws(
    () => startPosition(state, new Date(2026, 0, 5, 12), 2),
    (error) => error.code === 'DEPOSIT_REQUIRED'
  );
  assert.equal(state.needsNextCycle, true);
});

test('exibe a quantidade de cada compra aprovada em cada fila', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-queue-counts-'));
  const usersFile = path.join(directory, 'users.json');
  const salt = randomBytes(16);
  const password = 'senha-segura-1';
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const firstState = createInitialState();
  firstState.positionPurchases = [
    { id: 'a', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 1, queueOrigin: 'initial' },
    { id: 'b', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 3, queueOrigin: 'initial' },
    { id: 'c', unitValue: 10, quantity: 2, status: 'aprovado', approvedAt: 4 },
    { id: 'pending', unitValue: 5, quantity: 3, status: 'pendente' }
  ];
  const secondState = createInitialState();
  secondState.positionPurchases = [
    { id: 'd', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 2, queueOrigin: 'initial' }
  ];
  await fs.writeFile(usersFile, JSON.stringify({
    users: {
      'primeiro@example.com': { name: 'Mesmo nome', email: 'primeiro@example.com', passwordHash, state: firstState },
      'segundo@example.com': { name: 'Mesmo nome', email: 'segundo@example.com', passwordHash, state: secondState }
    }
  }));
  const server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'primeiro@example.com', password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const response = await fetch(`${baseUrl}/api/queues`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const queues = await response.json();
  assert.deepEqual(queues[5].map(({ position, isMine, purchasedPositions }) => [position, isMine, purchasedPositions]), [
    [1, true, 2], [2, true, 2], [3, false, 1], [4, true, 1]
  ]);
  assert.deepEqual(queues[10].map(({ isMine, purchasedPositions }) => [isMine, purchasedPositions]), [
    [true, 2], [true, 2]
  ]);
  assert.equal(queues[5].some((entry) => 'email' in entry), false);
});

test('aprova compras em ordem FIFO, sem duplicar posições, e mantém as filas após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-queues-'));
  const usersFile = path.join(directory, 'users.json');
  const salt = randomBytes(16);
  const password = 'senha-segura-1';
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const users = {};
  const addUser = (email, name, amount, unitValue) => {
    const state = createInitialState();
    if (amount) startPosition(state, new Date(), amount, unitValue, name);
    users[email] = { email, name, passwordHash, state };
  };
  addUser('ericksanttos81@gmail.com', 'Administrador', 0, 5);
  users['ericksanttos81@gmail.com'].role = 'admin';
  users['ericksanttos81@gmail.com'].adminEmailVerified = true;
  addUser('a@example.com', 'A', 1, 5);
  addUser('b@example.com', 'B', 2, 5);
  addUser('c@example.com', 'C', 3, 5);
  addUser('d@example.com', 'D', 1, 10);
  addUser('legacy@example.com', 'Legacy', 1, 10);
  users['b@example.com'].state.balance = 40;
  users['c@example.com'].state.balance = 70;
  users['legacy@example.com'].state.balance = 10;
  users['legacy@example.com'].state.positionPurchases[0].status = 'aprovado';
  users['legacy@example.com'].state.positionPurchases[0].approvedAt = 1;
  await fs.writeFile(usersFile, JSON.stringify({ users }));

  let server = createServer({ usersFilePath: usersFile });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const baseUrl = () => `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const response = await fetch(`${baseUrl()}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  const adminCookie = await login('ericksanttos81@gmail.com');
  const userCookie = await login('b@example.com');
  const manualEntry = await fetch(`${baseUrl()}/api/admin/cash`, {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'entrada', amount: '1,25', description: 'Manual', occurredAt: '2026-01-02T03:04:00.000Z' })
  });
  assert.equal(manualEntry.status, 201);
  const setStatus = (cookie, id, status) => fetch(`${baseUrl()}/api/admin/purchases/${id}/status`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status })
  });
  assert.equal((await setStatus(userCookie, 'A', 'aprovado')).status, 403);
  const originalNow = Date.now;
  try {
    Date.now = () => 1800000000000;
    for (const id of ['B', 'C', 'A', 'D']) {
      assert.equal((await setStatus(adminCookie, id, 'aprovado')).status, 200);
    }
    const repeated = await Promise.all([
      setStatus(adminCookie, 'B', 'aprovado'),
      setStatus(adminCookie, 'B', 'aprovado')
    ]);
    assert.deepEqual(repeated.map((response) => response.status), [200, 200]);
  } finally {
    Date.now = originalNow;
  }
  const readCash = async (cookie) => {
    const response = await fetch(`${baseUrl()}/api/admin/cash`, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
  let cash = await readCash(adminCookie);
  assert.equal(cash.totalEntriesCents, '4125');
  assert.equal(cash.entries.length, 5);
  assert.equal(cash.entries.find((entry) => entry.purchase_id === 'B').amount_cents, 1000);
  assert.equal(cash.entries.find((entry) => entry.purchase_id === 'C').amount_cents, 1500);
  assert.equal(cash.entries.find((entry) => entry.purchase_id === 'D').amount_cents, 1000);
  assert.match(cash.entries.find((entry) => entry.purchase_id === 'D').description, /R\$ 10.*d@example\.com/);
  const getQueues = async (cookie) => {
    const response = await fetch(`${baseUrl()}/api/queues`, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
  let queues = await getQueues(userCookie);
  assert.deepEqual(queues[5].map((entry) => entry.name), ['B', 'C', 'A']);
  assert.deepEqual(queues[5].map((entry) => entry.purchasedPositions), [2, 3, 1]);
  assert.deepEqual(queues[5].filter((entry) => entry.isMine).map((entry) => entry.position), [1]);
  assert.deepEqual(queues[10].map((entry) => entry.name), ['Legacy', 'D']);
  assert.deepEqual(queues[10].map((entry) => entry.purchasedPositions), [1, 1]);
  assert.equal((await setStatus(adminCookie, 'C', 'rejeitado')).status, 200);
  let savedUsers = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(savedUsers.users['b@example.com'].state.balance, 40);
  assert.equal(savedUsers.users['c@example.com'].state.balance, 70);
  assert.equal((await setStatus(adminCookie, 'C', 'aprovado')).status, 200);
  cash = await readCash(adminCookie);
  assert.equal(cash.totalEntriesCents, '4125');
  assert.equal(cash.entries.filter((entry) => entry.purchase_id === 'C').length, 1);
  queues = await getQueues(userCookie);
  assert.deepEqual(queues[5].map((entry) => entry.name), ['B', 'A', 'C']);
  await close();
  server = createServer({ usersFilePath: usersFile });
  await start();
  const newCookie = await login('b@example.com');
  assert.deepEqual(await getQueues(newCookie), queues);
  const newAdminCookie = await login('ericksanttos81@gmail.com');
  assert.equal((await setStatus(newAdminCookie, 'C', 'rejeitado')).status, 200);
  savedUsers = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(savedUsers.users['c@example.com'].state.balance, 70);
  assert.equal(savedUsers.users['c@example.com'].state.positionPurchases[0].balanceCredited, false);
  assert.equal((await setStatus(newAdminCookie, 'Legacy', 'rejeitado')).status, 200);
  savedUsers = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(savedUsers.users['legacy@example.com'].state.balance, 0);
  cash = await readCash(newAdminCookie);
  assert.equal(cash.totalEntriesCents, '4125');
  assert.equal((await setStatus(newAdminCookie, 'D', 'aprovado')).status, 200);
  assert.equal((await readCash(newAdminCookie)).totalEntriesCents, '4125');
});

test('cadastro, login e simulações são autenticados, persistidos e separados por conta', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const unauthorized = await fetch(`${baseUrl}/api/state`);
  assert.equal(unauthorized.status, 401);

  const registration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pessoa Um', email: 'UM@example.com', cpf: cpfForTest(1), password: 'senha-segura-1' })
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get('set-cookie').split(';', 1)[0];
  const createdResponse = await fetch(`${baseUrl}/api/positions`, {
    method: 'POST',
    headers: { Cookie: cookie }
  });
  assert.equal(createdResponse.status, 201);

  const secondRegistration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pessoa Dois', email: 'dois@example.com', cpf: cpfForTest(2), password: 'senha-segura-2' })
  });
  assert.equal(secondRegistration.status, 201);
  const secondCookie = secondRegistration.headers.get('set-cookie').split(';', 1)[0];
  const secondState = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: secondCookie } });
  assert.equal((await secondState.json()).positions.length, 0);

  const logout = await fetch(`${baseUrl}/api/logout`, {
    method: 'POST',
    headers: { Cookie: secondCookie }
  });
  assert.equal(logout.status, 200);
  const loggedOutState = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: secondCookie } });
  assert.equal(loggedOutState.status, 401);

  const invalidLogin = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'um@example.com', password: 'senha-errada' })
  });
  assert.equal(invalidLogin.status, 401);
  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'um@example.com', password: 'senha-segura-1' })
  });
  assert.equal(login.status, 200);

  const persisted = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(persisted.users['um@example.com'].state.positions.length, 1);
  assert.notEqual(persisted.users['um@example.com'].passwordHash, 'senha-segura-1');
});

test('mantém o limite diário de 15 posições na regra de domínio', () => {
  const state = createInitialState();
  const date = new Date(2026, 0, 5, 12);
  startPosition(state, date, 3, 5);
  startPosition(state, date, 3, 10);
  startPosition(state, date, 3, 5);
  startPosition(state, date, 3, 10);
  startPosition(state, date, 3, 5);

  assert.throws(
    () => startPosition(state, date, 1, 5),
    { code: 'DAILY_POSITION_LIMIT' }
  );
});

test('persiste e bloqueia compras durante o período de espera por conta', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  let server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pessoa', email: 'limite@example.com', cpf: cpfForTest(3), password: 'senha-segura-123' })
  });
  const cookie = registration.headers.get('set-cookie').split(';', 1)[0];
  const headers = { 'Content-Type': 'application/json', Cookie: cookie };

  for (const amount of [0, 6, 2.5, '1']) {
    const invalidPurchase = await fetch(`${baseUrl}/api/positions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ amount })
    });
    assert.equal(invalidPurchase.status, 400);
  }
  const invalidPlan = await fetch(`${baseUrl}/api/positions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ amount: 1, positionValue: 7 })
  });
  assert.equal(invalidPlan.status, 400);

  const confirmationId = 'purchase-with-cooldown';
  const purchase = await fetch(`${baseUrl}/api/positions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ amount: 2, positionValue: 5, confirmationId })
  });
  assert.equal(purchase.status, 201);
  const purchaseState = await purchase.json();
  assert.equal(purchaseState.dailyPositionCount, 2);
  assert.equal(
    purchaseState.positionPurchaseCooldownUntil - purchaseState.positionPurchaseCooldownStartedAt,
    120000
  );

  const blockedPurchase = await fetch(`${baseUrl}/api/positions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ amount: 1, positionValue: 5, confirmationId: 'purchase-blocked' })
  });
  assert.equal(blockedPurchase.status, 429);
  const cooldownError = await blockedPurchase.json();
  assert.equal(cooldownError.code, 'POSITION_PURCHASE_COOLDOWN');
  assert.equal(cooldownError.positionPurchaseCooldownUntil, purchaseState.positionPurchaseCooldownUntil);

  const persisted = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(
    persisted.users['limite@example.com'].state.positionPurchaseCooldownUntil,
    purchaseState.positionPurchaseCooldownUntil
  );

  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const restartedUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${restartedUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'limite@example.com', password: 'senha-segura-123' })
  });
  assert.equal(login.status, 200);
  const restartedCookie = login.headers.get('set-cookie').split(';', 1)[0];
  const restartedStateResponse = await fetch(`${restartedUrl}/api/state`, {
    headers: { Cookie: restartedCookie }
  });
  const restartedState = await restartedStateResponse.json();
  assert.equal(restartedState.positionPurchaseCooldownUntil, purchaseState.positionPurchaseCooldownUntil);
  const stillBlockedPurchase = await fetch(`${restartedUrl}/api/positions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: restartedCookie },
    body: JSON.stringify({ amount: 1, positionValue: 5, confirmationId: 'purchase-after-restart' })
  });
  assert.equal(stillBlockedPurchase.status, 429);
  assert.equal((await stillBlockedPurchase.json()).code, 'POSITION_PURCHASE_COOLDOWN');

  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  const expiredStore = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  expiredStore.users['limite@example.com'].state.positionPurchaseCooldownStartedAt = Date.now() - 121000;
  expiredStore.users['limite@example.com'].state.positionPurchaseCooldownUntil = Date.now() - 1000;
  await fs.writeFile(usersFile, JSON.stringify(expiredStore));
  server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const expiredUrl = `http://127.0.0.1:${server.address().port}`;
  const expiredLogin = await fetch(`${expiredUrl}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'limite@example.com', password: 'senha-segura-123' })
  });
  const expiredCookie = expiredLogin.headers.get('set-cookie').split(';', 1)[0];
  const afterExpiry = await fetch(`${expiredUrl}/api/positions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: expiredCookie },
    body: JSON.stringify({ amount: 1, positionValue: 5, confirmationId: 'purchase-after-expiry' })
  });
  assert.equal(afterExpiry.status, 201);
});

test('confirma uma compra apenas uma vez ao repetir o mesmo identificador', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const server = createServer({ usersFilePath: path.join(directory, 'users.json') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Pessoa',
      email: 'confirmacao@example.com',
      cpf: cpfForTest(77),
      password: 'senha-segura-123'
    })
  });
  const cookie = registration.headers.get('set-cookie').split(';', 1)[0];
  const headers = { 'Content-Type': 'application/json', Cookie: cookie };
  const confirmation = {
    amount: 2,
    positionValue: 5,
    confirmationId: 'confirmation-id-unique'
  };

  const firstConfirmation = await fetch(`${baseUrl}/api/positions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(confirmation)
  });
  assert.equal(firstConfirmation.status, 201);
  assert.equal((await firstConfirmation.json()).positions.length, 2);

  const duplicateConfirmation = await fetch(`${baseUrl}/api/positions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(confirmation)
  });
  assert.equal(duplicateConfirmation.status, 200);
  assert.equal((await duplicateConfirmation.json()).positions.length, 2);

  const reusedConfirmationId = await fetch(`${baseUrl}/api/positions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...confirmation, amount: 1 })
  });
  assert.equal(reusedConfirmationId.status, 409);

  const finalState = await fetch(`${baseUrl}/api/state`, { headers });
  const state = await finalState.json();
  assert.equal(state.positions.length, 2);
  assert.equal(state.dailyPositionCount, 2);
});

test('valida dados do cadastro e rejeita e-mail duplicado', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const server = createServer({ usersFilePath: path.join(directory, 'users.json') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const invalid = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'A', email: 'invalido', password: 'curta' })
  });
  assert.equal(invalid.status, 400);
  const missingCpf = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Pessoa',
      email: 'sem-cpf@example.com',
      password: 'senha-segura'
    })
  });
  assert.equal(missingCpf.status, 400);
  const invalidCpf = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Pessoa',
      email: 'cpf-invalido@example.com',
      cpf: 'x529.982.247-25',
      password: 'senha-segura'
    })
  });
  assert.equal(invalidCpf.status, 400);

  const registrationBody = JSON.stringify({
    name: 'Pessoa',
    email: 'pessoa@example.com',
    cpf: '529.982.247-25',
    password: 'senha-segura'
  });
  const first = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: registrationBody
  });
  assert.equal(first.status, 201);
  const duplicate = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: registrationBody
  });
  assert.equal(duplicate.status, 409);

  const duplicateCpf = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Outra Pessoa',
      email: 'outra-pessoa@example.com',
      cpf: '529 982 247 25',
      password: 'senha-segura'
    })
  });
  assert.equal(duplicateCpf.status, 409);
  assert.equal((await duplicateCpf.json()).error, 'CPF já cadastrado.');
  const persisted = JSON.parse(await fs.readFile(path.join(directory, 'users.json'), 'utf8'));
  assert.equal(persisted.users['pessoa@example.com'].cpf, '52998224725');
  assert.equal(persisted.users['outra-pessoa@example.com'], undefined);
});

test('impede reutilizar CPF armazenado como chave Pix em contas legadas', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  await fs.writeFile(usersFile, JSON.stringify({
    users: {
      'legada@example.com': {
        name: 'Pessoa Legada',
        email: 'legada@example.com',
        pixKey: { type: 'cpf', value: '529.982.247-25' }
      }
    }
  }));
  const server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Outra Pessoa',
      email: 'outra@example.com',
      cpf: '52998224725',
      password: 'senha-segura'
    })
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'CPF já cadastrado.');
  const persisted = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(persisted.users['outra@example.com'], undefined);
});

test('valida e persiste o telefone e mantém compatibilidade com cadastros sem o campo', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let cpfSeed = 10;
  async function register(email, phone, pixKeyType, pixKey) {
    const body = { name: 'Pessoa', email, cpf: cpfForTest(cpfSeed++), password: 'senha-segura-123' };
    if (phone !== undefined) body.phone = phone;
    if (pixKeyType !== undefined) {
      body.pixKeyType = pixKeyType;
      body.pixKey = pixKey;
    }
    return fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }

  assert.equal((await register(
    'telefone@example.com',
    '+55 (11) 98765-4321',
    'random',
    'A1B2C3D4-E5F6-4789-A012-3456789ABCDE'
  )).status, 201);
  assert.equal((await register('telefone-invalido@example.com', '12345')).status, 400);
  assert.equal((await register('legado@example.com')).status, 201);

  const persisted = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(persisted.users['telefone@example.com'].phone, '+5511987654321');
  assert.deepEqual(persisted.users['telefone@example.com'].pixKey, {
    type: 'random',
    value: 'a1b2c3d4-e5f6-4789-a012-3456789abcde'
  });
  assert.equal(persisted.users['legado@example.com'].phone, undefined);
});

test('torna a chave Pix obrigatória no cadastro', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const server = createServer({ usersFilePath: usersFile, sendRecoveryEmail: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let cpfSeed = 20;
  async function register(email, pixKeyType, pixKey) {
    return fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Pessoa',
        email,
        cpf: cpfForTest(cpfSeed++),
        password: 'senha-segura-123',
        pixKeyType,
        pixKey
      })
    });
  }

  const withoutPix = await register('sem-pix@example.com', 'cpf', '   ');
  assert.equal(withoutPix.status, 400);
  assert.equal((await withoutPix.json()).error, 'Chave Pix não adicionada');
  assert.equal((await register('email-pix@example.com', 'email', 'CHAVE@EXAMPLE.COM')).status, 201);
  assert.equal((await register('cpf-pix@example.com', 'cpf', '529.982.247-25')).status, 201);
  assert.equal((await register('aleatoria-pix@example.com', 'random', 'A1B2C3D4-E5F6-4789-A012-3456789ABCDE')).status, 201);
  assert.equal((await register('telefone-fixo-pix@example.com', 'phone', '(11) 3456-7890')).status, 201);
  assert.equal((await register('telefone-celular-pix@example.com', 'phone', '11987654321')).status, 201);
  assert.equal((await register('telefone-ddi-pix@example.com', 'phone', '+55 (11) 98765-4321')).status, 201);
  assert.equal((await register('email-invalido@example.com', 'email', 'chave-invalida')).status, 400);
  assert.equal((await register('cpf-invalido@example.com', 'cpf', '111.111.111-11')).status, 400);
  assert.equal((await register('aleatoria-invalida@example.com', 'random', 'nao-e-uuid')).status, 400);
  assert.equal((await register('telefone-pix-invalido@example.com', 'phone', '12345')).status, 400);
  assert.equal((await register('sem-tipo@example.com', '', 'chave@example.com')).status, 400);

  const persisted = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(persisted.users['sem-pix@example.com'], undefined);
  assert.deepEqual(persisted.users['email-pix@example.com'].pixKey, {
    type: 'email',
    value: 'chave@example.com'
  });
  assert.deepEqual(persisted.users['cpf-pix@example.com'].pixKey, {
    type: 'cpf',
    value: '52998224725'
  });
  assert.deepEqual(persisted.users['aleatoria-pix@example.com'].pixKey, {
    type: 'random',
    value: 'a1b2c3d4-e5f6-4789-a012-3456789abcde'
  });
  assert.deepEqual(persisted.users['telefone-fixo-pix@example.com'].pixKey, {
    type: 'phone', value: '+551134567890'
  });
  assert.deepEqual(persisted.users['telefone-celular-pix@example.com'].pixKey, {
    type: 'phone', value: '+5511987654321'
  });
  assert.deepEqual(persisted.users['telefone-ddi-pix@example.com'].pixKey, {
    type: 'phone', value: '+5511987654321'
  });
});

test('persiste cadastros e chave Pix no Supabase e os carrega no painel ADM após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const supabaseRows = new Map();
  const supabaseSettingsRows = new Map();
  const cashRows = [];
  let automaticEnabled = false;
  let cashUnavailable = false;
  let approvalFunctionMissing = false;
  let loseApprovalResponse = false;
  const legacySalt = randomBytes(16);
  const legacyHash = scryptSync('senha-legada-segura', legacySalt, 64);
  const localUsersFile = path.join(directory, 'first-users.json');
  const legacyState = createInitialState();
  startPosition(legacyState, new Date(), 3, 10, 'cash-purchase');
  await fs.writeFile(localUsersFile, JSON.stringify({
    users: {
      'legacy-pix@example.com': {
        name: 'Pessoa Migrada',
        email: 'legacy-pix@example.com',
        role: 'user',
        passwordHash: `${legacySalt.toString('hex')}:${legacyHash.toString('hex')}`,
        pixKey: { type: 'email', value: 'legada@example.com' },
        state: legacyState
      }
    }
  }));
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const table = url.pathname.split('/').pop();
    const headers = new Headers(options.headers);
    assert.equal(headers.get('apikey'), 'test-secret-key');
    assert.equal(headers.get('authorization'), 'Bearer test-secret-key');

    if (table === 'amigos_caixa_resumo') {
      const total = (type) => String(cashRows.filter((row) => row.type === type)
        .reduce((sum, row) => sum + row.amount_cents, 0));
      return new Response(JSON.stringify({ totalEntriesCents: total('entrada'), totalExitsCents: total('saida') }), { status: 200 });
    }
    if (table === 'amigos_caixa_configuracao') {
      if (options.method === 'PATCH') automaticEnabled = JSON.parse(options.body).automatico;
      return new Response(JSON.stringify([{ automatico: automaticEnabled }]), { status: 200 });
    }
    if (table === 'amigos_aprovar_compra_desbloquear') {
      if (approvalFunctionMissing) return new Response(JSON.stringify({
        code: 'PGRST202',
        message: 'Função de aprovação não encontrada',
        details: 'Assinatura não encontrada no schema',
        hint: 'Atualize o schema'
      }), { status: 404 });
      if (cashUnavailable) return new Response('Tabela indisponível', { status: 503 });
      const body = JSON.parse(options.body);
      const stored = supabaseRows.get(body.p_email);
      const purchase = stored.user_data.state.positionPurchases.find((item) => item.id === body.p_purchase_id);
      assert.equal(purchase.status, body.p_previous_status);
      assert.equal(stored.user_data.state.balance, body.p_previous_balance);
      assert.equal(body.p_new_balance, body.p_previous_balance);
      stored.user_data.state.balance = body.p_new_balance;
      purchase.status = 'aprovado';
      purchase.approvedAt = body.p_approved_at;
      purchase.balanceCredited = false;
      if (!cashRows.some((row) => row.purchase_id === body.p_purchase_id)) cashRows.push(body.p_entry);
      if (loseApprovalResponse) {
        loseApprovalResponse = false;
        throw new Error('Resposta da aprovação perdida após o commit');
      }
      return new Response(JSON.stringify({ block: null, clearNextCycle: false }), { status: 200 });
    }
    if (table === 'amigos_caixa') {
      if (cashUnavailable) return new Response('Tabela indisponível', { status: 503 });
      if (options.method === 'POST') {
        cashRows.push(...JSON.parse(options.body));
        return new Response(null, { status: 201 });
      }
      if (options.method === 'GET') return new Response(JSON.stringify([...cashRows].reverse()), { status: 200 });
    }
    if (options.method === 'GET') {
      let rows = table === 'amigos_usuarios'
        ? [...supabaseRows.values()]
        : [...supabaseSettingsRows.values()].filter((row) => row.setting_name === 'payment_plans');
      const headers = { 'Content-Type': 'application/json' };
      if (table === 'amigos_usuarios') {
        rows.sort((a, b) => a.email.localeCompare(b.email));
        const total = rows.length;
        const offset = Number(url.searchParams.get('offset')) || 0;
        rows = rows.slice(offset, offset + 2);
        headers['Content-Range'] = rows.length ? `${offset}-${offset + rows.length - 1}/${total}` : `*/${total}`;
      }
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers
      });
    }
    if (options.method === 'POST') {
      const rows = JSON.parse(options.body);
      if (['amigos_pix_config', 'amigos_configuracoes'].includes(table)) {
        for (const row of rows) supabaseSettingsRows.set(row.setting_name, row);
        return new Response(null, { status: 201 });
      }
      const duplicateCpf = rows.some((row) => row.cpf && [...supabaseRows.values()].some(
        (existing) => existing.email !== row.email && existing.cpf === row.cpf
      ));
      if (duplicateCpf) {
        return new Response(JSON.stringify({
          message: 'duplicate key value violates unique constraint "amigos_usuarios_cpf_unique"'
        }), { status: 409 });
      }
      for (const row of rows) supabaseRows.set(row.email, row);
      return new Response(null, { status: 201 });
    }
    throw new Error(`Unexpected Supabase method: ${options.method}`);
  };
  const servers = [];
  context.after(async () => {
    for (const server of servers) {
      if (!server.listening) continue;
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const serverOptions = {
    supabaseUrl: 'https://test.supabase.co',
    supabaseSecretKey: 'test-secret-key',
    fetchImpl,
    adminBootstrapPassword: 'Adm1n!234',
    sendRecoveryEmail: null
  };
  let firstServer = createServerWithOptions({
    ...serverOptions,
    usersFilePath: localUsersFile
  });
  servers.push(firstServer);
  await new Promise((resolve) => firstServer.listen(0, '127.0.0.1', resolve));
  let firstUrl = `http://127.0.0.1:${firstServer.address().port}`;

  const adminRegistration = await fetch(`${firstUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Administrador',
      email: 'ericksanttos81@gmail.com',
      cpf: cpfForTest(30),
      password: 'Adm1n!234'
    })
  });
  assert.equal(adminRegistration.status, 201);
  let adminCookie = adminRegistration.headers.get('set-cookie').split(';', 1)[0];

  const toggle = await fetch(`${firstUrl}/api/admin/cash/automatic`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ enabled: true })
  });
  assert.equal(toggle.status, 200);
  assert.equal(automaticEnabled, true);
  assert.equal((await fetch(`${firstUrl}/api/admin/cash/automatic`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ enabled: false })
  })).status, 200);

  const cashBody = { type: 'entrada', amount: '12,34', description: 'Supabase', occurredAt: '2026-01-02T03:04:00.000Z' };
  const saveCash = () => fetch(`${firstUrl}/api/admin/cash`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify(cashBody)
  });
  assert.equal((await saveCash()).status, 201);
  assert.equal(cashRows[0].amount_cents, 1234);
  cashUnavailable = true;
  assert.equal((await saveCash()).status, 503);
  assert.equal(cashRows.length, 1);
  cashUnavailable = false;
  const approve = () => fetch(`${firstUrl}/api/admin/purchases/cash-purchase/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ status: 'aprovado' })
  });
  approvalFunctionMissing = true;
  const missingFunction = await approve();
  assert.equal(missingFunction.status, 503);
  const missingFunctionError = await missingFunction.json();
  assert.match(missingFunctionError.error, /PGRST202.*Função de aprovação não encontrada.*Assinatura não encontrada no schema.*Atualize o schema/);
  assert.equal(supabaseRows.get('legacy-pix@example.com').user_data.state.positionPurchases[0].status, 'pendente');
  approvalFunctionMissing = false;
  cashUnavailable = true;
  assert.equal((await approve()).status, 503);
  assert.equal(supabaseRows.get('legacy-pix@example.com').user_data.state.positionPurchases[0].status, 'pendente');
  assert.equal(supabaseRows.get('legacy-pix@example.com').user_data.state.positionPurchases[0].balanceCredited, undefined);
  cashUnavailable = false;
  const uncertain = await approve();
  assert.equal(uncertain.status, 503);
  assert.equal((await uncertain.json()).code, 'FINANCIAL_STATE_UNCERTAIN');
  const restartFirstServer = async () => {
    await new Promise((resolve, reject) => firstServer.close((error) => error ? reject(error) : resolve()));
    firstServer = createServerWithOptions({ ...serverOptions, usersFilePath: localUsersFile });
    servers.push(firstServer);
    await new Promise((resolve) => firstServer.listen(0, '127.0.0.1', resolve));
    firstUrl = `http://127.0.0.1:${firstServer.address().port}`;
    const relogin = await fetch(`${firstUrl}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ericksanttos81@gmail.com', password: 'Adm1n!234' })
    });
    assert.equal(relogin.status, 200);
    adminCookie = relogin.headers.get('set-cookie').split(';', 1)[0];
  };
  await restartFirstServer();
  loseApprovalResponse = true;
  assert.equal((await approve()).status, 503);
  assert.equal(supabaseRows.get('legacy-pix@example.com').user_data.state.positionPurchases[0].status, 'aprovado');
  assert.equal((await approve()).status, 503);
  await restartFirstServer();
  assert.equal((await approve()).status, 200);
  assert.equal((await approve()).status, 200);
  assert.equal(supabaseRows.get('legacy-pix@example.com').user_data.state.balance, 0);
  assert.equal(supabaseRows.get('legacy-pix@example.com').user_data.state.positionPurchases[0].balanceCredited, false);
  assert.equal(cashRows.filter((row) => row.purchase_id === 'cash-purchase').length, 1);
  assert.equal(cashRows.find((row) => row.purchase_id === 'cash-purchase').amount_cents, 3000);

  const userRegistration = await fetch(`${firstUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Pessoa Pix',
      email: 'pix@example.com',
      cpf: cpfForTest(31),
      password: 'senha-segura-123',
      referralCode: supabaseRows.get('ericksanttos81@gmail.com').user_data.referralCode,
      pixKeyType: 'email',
      pixKey: 'chave@example.com'
    })
  });
  assert.equal(userRegistration.status, 201);
  const userCookie = userRegistration.headers.get('set-cookie').split(';', 1)[0];
  assert.deepEqual(supabaseRows.get('legacy-pix@example.com').pix_key, {
    type: 'email',
    value: 'legada@example.com'
  });
  assert.deepEqual(supabaseRows.get('pix@example.com').pix_key, {
    type: 'email',
    value: 'chave@example.com'
  });
  assert.equal(supabaseRows.get('pix@example.com').cpf, cpfForTest(31));
  assert.equal(supabaseRows.get('pix@example.com').user_data.cpf, cpfForTest(31));
  assert.equal(supabaseRows.get('pix@example.com').user_data.referredBy, 'ericksanttos81@gmail.com');

  const paymentPlans = Object.fromEntries([5, 10, 15, 20, 25].map((amount) => [
    amount,
    {
      qrCodeSrc: `https://example.com/supabase-qr-${amount}.png`,
      copyPasteCode: `SUPABASE-PIX-${amount}`
    }
  ]));
  const savePlansResponse = await fetch(`${firstUrl}/api/admin/payment-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ paymentPlans })
  });
  assert.equal(savePlansResponse.status, 200);
  assert.deepEqual(supabaseSettingsRows.get('payment_plans').setting_value, paymentPlans);
  const userPlanResponse = await fetch(`${firstUrl}/api/payment-plans/15`, {
    headers: { Cookie: userCookie }
  });
  assert.deepEqual((await userPlanResponse.json()).paymentPlan, {
    amount: 15,
    ...paymentPlans[15]
  });
  const checkoutPlans = Object.fromEntries(['5-1', '5-2', '5-3', '10-1', '10-2', '10-3']
    .map((key) => [key, `https://example.com/supabase-${key}`]));
  const savedCheckout = await fetch(`${firstUrl}/api/admin/payment-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ checkoutPlans })
  });
  assert.equal(savedCheckout.status, 200);
  assert.equal(supabaseSettingsRows.get('payment_plans').setting_value[10].checkout_url, checkoutPlans['5-2']);
  assert.equal(supabaseSettingsRows.get('payment_plans').setting_value[10].checkout_url_10, checkoutPlans['10-1']);

  supabaseRows.set('external@example.com', {
    email: 'external@example.com',
    name: 'Conta externa',
    cpf: cpfForTest(38),
    pix_key: { type: 'email', value: 'coluna@example.com' },
    user_data: {
      email: 'external@example.com', cpf: cpfForTest(38),
      pixKey: { type: 'email', value: 'antiga@example.com' }
    }
  });
  const duplicateCpfResponse = await fetch(`${firstUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Outra pessoa',
      email: 'duplicate@example.com',
      cpf: cpfForTest(38),
      password: 'senha-segura-123'
    })
  });
  assert.equal(duplicateCpfResponse.status, 409);
  assert.equal((await duplicateCpfResponse.json()).error, 'CPF já cadastrado.');
  assert.equal(supabaseRows.has('duplicate@example.com'), false);

  supabaseRows.get('legacy-pix@example.com').pix_key = null;
  await new Promise((resolve, reject) => {
    firstServer.close((error) => error ? reject(error) : resolve());
  });

  const restartedServer = createServerWithOptions({
    ...serverOptions,
    usersFilePath: path.join(directory, 'restarted-users.json')
  });
  servers.push(restartedServer);
  await new Promise((resolve) => restartedServer.listen(0, '127.0.0.1', resolve));
  const restartedUrl = `http://127.0.0.1:${restartedServer.address().port}`;
  const adminLogin = await fetch(`${restartedUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'ERICKSANTTOS81@GMAIL.COM',
      password: 'Adm1n!234'
    })
  });
  assert.equal(adminLogin.status, 200);
  const restartedAdminCookie = adminLogin.headers.get('set-cookie').split(';', 1)[0];
  const savedReferrals = await fetch(`${restartedUrl}/api/referrals`, { headers: { Cookie: restartedAdminCookie } });
  assert.deepEqual((await savedReferrals.json()).referrals, [{ name: 'Pes*** P***', email: 'p***@***' }]);
  const reversePurchase = await fetch(`${restartedUrl}/api/admin/purchases/cash-purchase/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: restartedAdminCookie },
    body: JSON.stringify({ status: 'rejeitado' })
  });
  assert.equal(reversePurchase.status, 200);
  assert.equal((await reversePurchase.json()).userBalance, 0);
  const cashResponse = await fetch(`${restartedUrl}/api/admin/cash`, {
    headers: { Cookie: restartedAdminCookie }
  });
  assert.equal(cashResponse.status, 200);
  const cashResult = await cashResponse.json();
  assert.equal(cashResult.totalEntriesCents, '4234');
  assert.equal(cashResult.totalExitsCents, '0');
  assert.equal(cashResult.automaticEnabled, false);
  assert.ok(cashResult.entries.some((entry) => entry.description === 'Supabase'));
  assert.ok(cashResult.entries.some((entry) => entry.purchase_id === 'cash-purchase'));
  const overviewResponse = await fetch(`${restartedUrl}/api/admin/overview`, {
    headers: { Cookie: restartedAdminCookie }
  });

  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  assert.deepEqual(overview.paymentPlans.map((plan) => plan.unitValue), [5, 10, 15, 20, 25]);
  assert.equal(overview.paymentPlans.every((plan) => plan.qrCodeConfigured && plan.copyPasteConfigured), true);
  assert.deepEqual(overview.users.find((user) => user.email === 'pix@example.com').pixKey, {
    type: 'email',
    value: 'chave@example.com'
  });
  assert.deepEqual(overview.users.find((user) => user.email === 'legacy-pix@example.com').pixKey, {
    type: 'email',
    value: 'legada@example.com'
  });
  assert.deepEqual(overview.users.find((user) => user.email === 'external@example.com').pixKey, {
    type: 'email',
    value: 'coluna@example.com'
  });
  const userLogin = await fetch(`${restartedUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'pix@example.com',
      password: 'senha-segura-123'
    })
  });
  assert.equal(userLogin.status, 200);
  const restartedUserCookie = userLogin.headers.get('set-cookie').split(';', 1)[0];
  const restartedPlanResponse = await fetch(`${restartedUrl}/api/payment-plans/25`, {
    headers: { Cookie: restartedUserCookie }
  });
  assert.deepEqual((await restartedPlanResponse.json()).paymentPlan, {
    amount: 25,
    ...paymentPlans[25]
  });
  for (const [unitValue, quantity] of [[5, 2], [10, 1]]) {
    const response = await fetch(`${restartedUrl}/api/payment-plans/10?unitValue=${unitValue}`, {
      headers: { Cookie: restartedUserCookie }
    });
    assert.equal((await response.json()).paymentPlan.checkout_url, checkoutPlans[`${unitValue}-${quantity}`]);
  }
});

test('Caixa restringe acesso, valida e persiste entradas e saídas locais após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-caixa-'));
  const usersFilePath = path.join(directory, 'users.json');
  const servers = [];
  context.after(async () => {
    for (const server of servers) {
      if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  async function start() {
    const server = createServer({ usersFilePath, adminBootstrapPassword: 'Adm1n!234', sendRecoveryEmail: null });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }
  let url = await start();
  async function register(email, cpf) {
    const response = await fetch(`${url}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Pessoa', email, cpf, password: 'Adm1n!234' })
    });
    assert.equal(response.status, 201);
    return response.headers.get('set-cookie').split(';', 1)[0];
  }
  const adminCookie = await register('ericksanttos81@gmail.com', cpfForTest(70));
  const userCookie = await register('caixa-user@example.com', cpfForTest(71));
  const entry = { type: 'entrada', amount: '10,25', description: 'Entrada manual', occurredAt: '2026-01-02T03:04:00.000Z' };
  function callCash(cookie, body) {
    return fetch(`${url}/api/admin/cash`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  }
  for (const body of [undefined, entry]) {
    assert.equal((await callCash(null, body)).status, 401);
    assert.equal((await callCash(userCookie, body)).status, 403);
  }
  const toggle = (cookie, enabled) => fetch(`${url}/api/admin/cash/automatic`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ enabled })
  });
  assert.equal((await toggle(null, true)).status, 401);
  assert.equal((await toggle(userCookie, true)).status, 403);
  assert.equal((await toggle(adminCookie, 'true')).status, 400);
  assert.equal((await toggle(adminCookie, true)).status, 200);
  for (const invalid of [
    null,
    { ...entry, amount: '0' },
    { ...entry, amount: '1.001' },
    { ...entry, amount: '-1' },
    { ...entry, type: 'outro' },
    { ...entry, description: '   ' },
    { ...entry, occurredAt: '2026-02-30T03:04:00.000Z' }
  ]) {
    assert.equal((await callCash(adminCookie, invalid)).status, 400);
  }
  const results = await Promise.all([
    callCash(adminCookie, entry),
    callCash(adminCookie, { ...entry, type: 'saida', amount: '2.50', description: '<teste>' })
  ]);
  assert.deepEqual(results.map((response) => response.status), [201, 201]);
  assert.equal((await callCash(adminCookie)).status, 200);
  await new Promise((resolve, reject) => servers[0].close((error) => error ? reject(error) : resolve()));
  url = await start();
  const login = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ericksanttos81@gmail.com', password: 'Adm1n!234' })
  });
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const { entries, totalEntriesCents, totalExitsCents, automaticEnabled } = await (await callCash(cookie)).json();
  assert.equal(totalEntriesCents, '1025');
  assert.equal(totalExitsCents, '250');
  assert.equal(automaticEnabled, true);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map(({ type, amount_cents, description }) => ({ type, amount_cents, description }))
    .sort((a, b) => a.type.localeCompare(b.type)), [
    { type: 'entrada', amount_cents: 1025, description: 'Entrada manual' },
    { type: 'saida', amount_cents: 250, description: '<teste>' }
  ]);
});

test('Caixa soma todas as entradas mesmo quando o histórico mostra apenas 100', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-caixa-total-'));
  const usersFilePath = path.join(directory, 'users.json');
  const entries = Array.from({ length: 105 }, (_, index) => ({
    id: String(index), type: index === 104 ? 'saida' : 'entrada', amount_cents: 101,
    description: 'Registro', occurred_at: '2026-01-02T03:04:00.000Z', created_at: '2026-01-02T03:04:00.000Z'
  }));
  await fs.writeFile(path.join(directory, 'caixa.json'), JSON.stringify(entries));
  const server = createServer({ usersFilePath, adminBootstrapPassword: 'Adm1n!234' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${url}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'ADM', email: 'ericksanttos81@gmail.com', cpf: cpfForTest(72), password: 'Adm1n!234' })
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get('set-cookie').split(';', 1)[0];
  const response = await fetch(`${url}/api/admin/cash`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const cash = await response.json();
  assert.equal(cash.entries.length, 100);
  assert.equal(cash.totalEntriesCents, '10504');
});

test('login e cadastro usam CPF em user_data se colunas opcionais e configuração Pix estiverem indisponíveis', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const supabaseRows = new Map();
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const table = url.pathname.split('/').pop();
    if (table === 'amigos_usuarios' && options.method === 'GET') {
      const selectedColumns = url.searchParams.get('select') || '';
      const missingColumn = ['cpf', 'pix_key'].find((column) => selectedColumns.split(',').includes(column));
      if (missingColumn) {
        return new Response(JSON.stringify({
          code: 'PGRST204',
          message: `Could not find the '${missingColumn}' column of 'amigos_usuarios' in the schema cache`
        }), { status: 400 });
      }
      return new Response(JSON.stringify([...supabaseRows.values()]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (table === 'amigos_usuarios' && options.method === 'POST') {
      const rows = JSON.parse(options.body);
      const missingColumn = rows.some((row) => Object.prototype.hasOwnProperty.call(row, 'cpf'))
        ? 'cpf'
        : rows.some((row) => Object.prototype.hasOwnProperty.call(row, 'pix_key'))
          ? 'pix_key'
          : '';
      if (missingColumn) {
        return new Response(JSON.stringify({
          code: 'PGRST204',
          message: `Could not find the '${missingColumn}' column of 'amigos_usuarios' in the schema cache`
        }), { status: 400 });
      }
      for (const row of rows) supabaseRows.set(row.email, row);
      return new Response(null, { status: 201 });
    }
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') {
      return new Response(JSON.stringify({ message: 'temporarily unavailable' }), { status: 503 });
    }
    throw new Error(`Unexpected Supabase request: ${options.method} ${table}`);
  };
  const servers = [];
  context.after(async () => {
    for (const server of servers) {
      if (!server.listening) continue;
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const serverOptions = {
    usersFilePath: usersFile,
    supabaseUrl: 'https://test.supabase.co',
    supabaseSecretKey: 'test-secret-key',
    fetchImpl,
    sendRecoveryEmail: null
  };
  const server = createServerWithOptions(serverOptions);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Pessoa Supabase',
      email: 'supabase-user@example.com',
      cpf: cpfForTest(39),
      password: 'senha-segura-123'
    })
  });
  assert.equal(registration.status, 201);
  assert.equal(supabaseRows.get('supabase-user@example.com').user_data.cpf, cpfForTest(39));
  assert.equal(Object.prototype.hasOwnProperty.call(supabaseRows.get('supabase-user@example.com'), 'cpf'), false);

  const duplicateCpf = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Outra Pessoa',
      email: 'supabase-duplicate@example.com',
      cpf: cpfForTest(39),
      password: 'senha-segura-123'
    })
  });
  assert.equal(duplicateCpf.status, 409);
  assert.equal((await duplicateCpf.json()).error, 'CPF já cadastrado.');

  const planResponse = await fetch(`${baseUrl}/api/payment-plans/25`, {
    headers: { Cookie: registration.headers.get('set-cookie').split(';', 1)[0] }
  });
  assert.equal(planResponse.status, 200);
  assert.deepEqual((await planResponse.json()).paymentPlan, {
    amount: 25,
    qrCodeSrc: '',
    copyPasteCode: ''
  });

  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  const restartedServer = createServerWithOptions({
    ...serverOptions,
    usersFilePath: path.join(directory, 'restarted-users.json')
  });
  servers.push(restartedServer);
  await new Promise((resolve) => restartedServer.listen(0, '127.0.0.1', resolve));
  const restartedUrl = `http://127.0.0.1:${restartedServer.address().port}`;
  const login = await fetch(`${restartedUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'supabase-user@example.com',
      password: 'senha-segura-123'
    })
  });
  assert.equal(login.status, 200);
  const duplicateAfterRestart = await fetch(`${restartedUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Outra Pessoa',
      email: 'supabase-duplicate-after-restart@example.com',
      cpf: cpfForTest(39),
      password: 'senha-segura-123'
    })
  });
  assert.equal(duplicateAfterRestart.status, 409);
  assert.equal((await duplicateAfterRestart.json()).error, 'CPF já cadastrado.');
});

test('login e cadastro retornam erro específico se o armazenamento de usuários estiver indisponível', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const server = createServerWithOptions({
    usersFilePath: path.join(directory, 'users.json'),
    supabaseUrl: 'https://test.supabase.co',
    supabaseSecretKey: 'test-secret-key',
    fetchImpl: async () => new Response(JSON.stringify({ message: 'temporarily unavailable' }), { status: 503 }),
    sendRecoveryEmail: null
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const [pathname, body] of [
    ['/api/login', { email: 'existing@example.com', password: 'senha-segura-123' }],
    ['/api/register', {
      name: 'Pessoa',
      email: 'new@example.com',
      cpf: cpfForTest(40),
      password: 'senha-segura-123'
    }]
  ]) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, 503);
    const result = await response.json();
    assert.equal(result.code, 'USER_STORE_UNAVAILABLE');
    assert.match(result.error, /carregar as contas do armazenamento configurado/);
    assert.notEqual(result.error, 'Erro interno ao processar a simulação.');
  }
});

test('recupera a senha no modo demonstração e invalida o código após redefinir', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const server = createServer({ usersFilePath: usersFile, sendRecoveryEmail: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pessoa', email: 'pessoa@example.com', cpf: cpfForTest(32), password: 'senha-antiga' })
  });
  const cookie = registration.headers.get('set-cookie').split(';', 1)[0];
  const requestCode = await fetch(`${baseUrl}/api/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'PESSOA@example.com' })
  });
  const codeResult = await requestCode.json();
  assert.equal(requestCode.status, 200);
  assert.equal(codeResult.mode, 'demo');
  assert.match(codeResult.demoCode, /^\d{8}$/);
  const repeatedRequest = await fetch(`${baseUrl}/api/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'pessoa@example.com' })
  });
  assert.equal(repeatedRequest.status, 429);

  const wrongCode = codeResult.demoCode === '00000000' ? '11111111' : '00000000';
  const invalidAttempt = await fetch(`${baseUrl}/api/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'pessoa@example.com',
      code: wrongCode,
      password: 'senha-nova-segura'
    })
  });
  assert.equal(invalidAttempt.status, 400);

  const reset = await fetch(`${baseUrl}/api/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'pessoa@example.com',
      code: codeResult.demoCode,
      password: 'senha-nova-segura'
    })
  });
  assert.equal(reset.status, 200);

  const oldPasswordLogin = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'pessoa@example.com', password: 'senha-antiga' })
  });
  assert.equal(oldPasswordLogin.status, 401);
  const newPasswordLogin = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'pessoa@example.com', password: 'senha-nova-segura' })
  });
  assert.equal(newPasswordLogin.status, 200);

  const reusedCode = await fetch(`${baseUrl}/api/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'pessoa@example.com',
      code: codeResult.demoCode,
      password: 'outra-senha-segura'
    })
  });
  assert.equal(reusedCode.status, 400);
  const revokedSession = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  assert.equal(revokedSession.status, 401);
  const unknownAccount = await fetch(`${baseUrl}/api/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'inexistente@example.com' })
  });
  const unknownResult = await unknownAccount.json();
  assert.equal(unknownAccount.status, 200);
  assert.equal(unknownResult.demoCode, undefined);

  await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Outra Pessoa', email: 'outra@example.com', cpf: cpfForTest(36), password: 'senha-antiga' })
  });
  const secondRequest = await fetch(`${baseUrl}/api/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'outra@example.com' })
  });
  const secondCode = (await secondRequest.json()).demoCode;
  const invalidCode = secondCode === '00000000' ? '11111111' : '00000000';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const failedAttempt = await fetch(`${baseUrl}/api/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'outra@example.com',
        code: invalidCode,
        password: 'senha-nova-segura'
      })
    });
    assert.equal(failedAttempt.status, 400);
  }
  const lockedChallenge = await fetch(`${baseUrl}/api/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'outra@example.com',
      code: secondCode,
      password: 'senha-nova-segura'
    })
  });
  assert.equal(lockedChallenge.status, 400);
});

test('envia código pelo serviço SMTP sem expô-lo na resposta', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const sentCodes = [];
  const server = createServer({
    usersFilePath: path.join(directory, 'users.json'),
    sendRecoveryEmail: async (email, code) => sentCodes.push({ email, code })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pessoa', email: 'pessoa@example.com', cpf: cpfForTest(37), password: 'senha-antiga' })
  });
  const response = await fetch(`${baseUrl}/api/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'pessoa@example.com' })
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.equal(result.sent, true);
  assert.equal(result.demoCode, undefined);
  assert.equal(sentCodes.length, 1);
  assert.equal(sentCodes[0].email, 'pessoa@example.com');
  assert.match(sentCodes[0].code, /^\d{8}$/);
});

test('configura o ADM pelo fluxo normal sem SMTP e restringe o painel', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const bootstrapPassword = 'Adm1n!234';
  const server = createServer({
    usersFilePath: usersFile,
    adminBootstrapPassword: bootstrapPassword,
    sendRecoveryEmail: null
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminRegistration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Erick',
      email: 'ERICKSANTTOS81@GMAIL.COM',
      cpf: cpfForTest(33),
      password: bootstrapPassword
    })
  });
  assert.equal(adminRegistration.status, 201);
  const adminResult = await adminRegistration.json();
  assert.equal(adminResult.user.role, 'admin');
  const adminCookie = adminRegistration.headers.get('set-cookie').split(';', 1)[0];

  const ordinaryRegistration = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Usuário Comum',
      email: 'user@example.com',
      cpf: cpfForTest(34),
      password: bootstrapPassword
    })
  });
  assert.equal(ordinaryRegistration.status, 201);
  const ordinaryResult = await ordinaryRegistration.json();
  assert.equal(ordinaryResult.user.role, 'user');
  const ordinaryCookie = ordinaryRegistration.headers.get('set-cookie').split(';', 1)[0];

  const forbiddenOverview = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Cookie: ordinaryCookie }
  });
  assert.equal(forbiddenOverview.status, 403);
  const adminOverview = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Cookie: adminCookie }
  });
  assert.equal(adminOverview.status, 200);
  const overview = await adminOverview.json();
  assert.deepEqual(overview.paymentPlans.map((plan) => plan.unitValue), [5, 10, 15, 20, 25]);
  assert.equal(overview.users.length, 2);
  assert.equal(overview.users.find((user) => user.email === 'user@example.com').role, 'user');
  assert.equal(JSON.stringify(overview).includes('passwordHash'), false);

  const paymentPlans = Object.fromEntries([5, 10, 15, 20, 25].map((amount) => [
    amount,
    {
      qrCodeSrc: `https://example.com/qr-${amount}.png`,
      copyPasteCode: `PIX-COPIA-COLA-${amount}`
    }
  ]));
  const forbiddenPixSettings = await fetch(`${baseUrl}/api/admin/payment-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ordinaryCookie },
    body: JSON.stringify({ paymentPlans })
  });
  assert.equal(forbiddenPixSettings.status, 403);
  const savedPixSettings = await fetch(`${baseUrl}/api/admin/payment-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ paymentPlans })
  });
  assert.equal(savedPixSettings.status, 200);
  for (const amount of [5, 10, 15, 20, 25]) {
    const userPlanResponse = await fetch(`${baseUrl}/api/payment-plans/${amount}`, {
      headers: { Cookie: ordinaryCookie }
    });
    assert.equal(userPlanResponse.status, 200);
    assert.deepEqual((await userPlanResponse.json()).paymentPlan, {
      amount,
      ...paymentPlans[amount]
    });
  }
  const invalidPaymentPlans = {
    ...paymentPlans,
    15: { qrCodeSrc: 'javascript:alert(1)', copyPasteCode: 'PIX-INVALIDO' }
  };
  const invalidSettingsResponse = await fetch(`${baseUrl}/api/admin/payment-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ paymentPlans: invalidPaymentPlans })
  });
  assert.equal(invalidSettingsResponse.status, 400);
  const persistedPaymentPlans = JSON.parse(await fs.readFile(usersFile, 'utf8')).paymentPlans;
  assert.deepEqual(persistedPaymentPlans, paymentPlans);

  const removedSetupRoute = await fetch(`${baseUrl}/api/admin/setup-status`, {
    headers: { Cookie: adminCookie }
  });
  assert.equal(removedSetupRoute.status, 404);
});

test('promove pelo login a conta existente do e-mail autorizado e preserva os dados', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const salt = randomBytes(16);
  const oldPasswordHash = scryptSync('senha-admin-anterior', salt, 64);
  const bootstrapPassword = 'Adm1n!234';
  await fs.writeFile(usersFile, JSON.stringify({
    users: {
      'ERICKSANTTOS81@GMAIL.COM': {
        name: 'Administrador existente',
        email: 'ERICKSANTTOS81@GMAIL.COM',
        role: 'user',
        passwordHash: `${salt.toString('hex')}:${oldPasswordHash.toString('hex')}`,
        phone: '+5511999999999',
        pixKey: { type: 'email', value: 'pix@example.com' },
        state: { ...createInitialState(), balance: 42 }
      }
    }
  }));
  const server = createServer({
    usersFilePath: usersFile,
    adminBootstrapPassword: bootstrapPassword,
    sendRecoveryEmail: null
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const login = await fetch(`http://127.0.0.1:${server.address().port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'Ericksanttos81@Gmail.com', password: bootstrapPassword })
  });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).user.role, 'admin');

  const persisted = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  const promotedUser = persisted.users['ericksanttos81@gmail.com'];
  assert.equal(promotedUser.role, 'admin');
  assert.equal(promotedUser.adminAccessProvisioned, true);
  assert.equal(promotedUser.phone, '+5511999999999');
  assert.deepEqual(promotedUser.pixKey, { type: 'email', value: 'pix@example.com' });
  assert.equal(promotedUser.state.balance, 42);
  const savedPasswordHash = promotedUser.passwordHash;

  const restartedServer = createServer({
    usersFilePath: usersFile,
    adminBootstrapPassword: bootstrapPassword,
    sendRecoveryEmail: null
  });
  await new Promise((resolve) => restartedServer.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      restartedServer.close((error) => error ? reject(error) : resolve());
    });
  });
  const restartedLogin = await fetch(`http://127.0.0.1:${restartedServer.address().port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ERICKSANTTOS81@GMAIL.COM', password: bootstrapPassword })
  });
  assert.equal(restartedLogin.status, 200);
  assert.equal((await restartedLogin.json()).user.role, 'admin');
  const restartedData = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(restartedData.users['ericksanttos81@gmail.com'].passwordHash, savedPasswordHash);
});

test('sem senha inicial no servidor, o e-mail autorizado permanece usuário comum', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const server = createServer({
    usersFilePath: path.join(directory, 'users.json'),
    adminBootstrapPassword: '',
    sendRecoveryEmail: null
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Erick',
      email: 'Ericksanttos81@Gmail.com',
      cpf: cpfForTest(35),
      password: 'senha-segura-1'
    })
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).user.role, 'user');
});

test('promove a conta ADM já verificada ao iniciar, normalizando o e-mail', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const salt = randomBytes(16);
  const password = 'senha-admin-existente';
  const passwordHash = scryptSync(password, salt, 64);
  await fs.writeFile(usersFile, JSON.stringify({
    users: {
      'ERICKSANTTOS81@GMAIL.COM': {
        name: 'Administrador existente',
        email: 'ERICKSANTTOS81@GMAIL.COM',
        role: 'user',
        adminEmailVerified: true,
        passwordHash: `${salt.toString('hex')}:${passwordHash.toString('hex')}`,
        state: createInitialState()
      }
    }
  }));
  const server = createServer({ usersFilePath: usersFile, sendRecoveryEmail: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'Ericksanttos81@Gmail.com', password })
  });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).user.role, 'admin');
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];

  const overview = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Cookie: cookie }
  });
  assert.equal(overview.status, 200);

  const persisted = JSON.parse(await fs.readFile(usersFile, 'utf8'));
  assert.equal(persisted.users['ericksanttos81@gmail.com'].role, 'admin');
});

test('não expõe códigos de recuperação da conta ADM quando SMTP não está configurado', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'position-simulator-'));
  const usersFile = path.join(directory, 'users.json');
  const salt = randomBytes(16);
  const passwordHash = scryptSync('senha-admin-segura', salt, 64);
  await fs.writeFile(usersFile, JSON.stringify({
    users: {
      'ericksanttos81@gmail.com': {
        name: 'Administrador',
        email: 'ericksanttos81@gmail.com',
        role: 'admin',
        adminEmailVerified: true,
        passwordHash: `${salt.toString('hex')}:${passwordHash.toString('hex')}`,
        state: createInitialState()
      }
    }
  }));
  const server = createServer({ usersFilePath: usersFile, sendRecoveryEmail: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ERICKSANTTOS81@GMAIL.COM' })
  });
  assert.equal(response.status, 503);
  const result = await response.json();
  assert.equal(result.demoCode, undefined);
  assert.match(result.error, /SMTP/);
});

test('modo de manutenção bloqueia contas comuns, libera contas selecionadas e persiste localmente', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-maintenance-'));
  const usersFile = path.join(directory, 'users.json');
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const blockedEmail = 'bloqueado@example.com';
  const allowedEmail = 'liberado@example.com';
  const makeUser = (email, role) => ({
    name: email,
    email,
    accountGeneration: randomUUID(),
    passwordHash,
    role,
    ...(role === 'admin' ? { adminAccessProvisioned: true } : {}),
    referrals: [],
    state: createInitialState()
  });
  await fs.writeFile(usersFile, JSON.stringify({
    users: {
      [adminEmail]: makeUser(adminEmail, 'admin'),
      [blockedEmail]: makeUser(blockedEmail, 'user'),
      [allowedEmail]: makeUser(allowedEmail, 'user')
    }
  }));

  let server = createServer({ usersFilePath: usersFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function login(email) {
    const response = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const cookie = response.headers.get('set-cookie');
    return { response, cookie: cookie ? cookie.split(';')[0] : '' };
  }

  const adminLogin = await login(adminEmail);
  assert.equal(adminLogin.response.status, 200);
  const activate = await fetch(`${base}/api/admin/maintenance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminLogin.cookie },
    body: JSON.stringify({ active: true, allowedEmails: [allowedEmail] })
  });
  assert.equal(activate.status, 200);

  const publicStatus = await fetch(`${base}/api/maintenance/status`);
  assert.equal(publicStatus.status, 200);
  assert.deepEqual(await publicStatus.json(), { active: true, blocked: true });

  const blockedLogin = await login(blockedEmail);
  assert.equal(blockedLogin.response.status, 503);
  assert.equal((await blockedLogin.response.json()).code, 'MAINTENANCE_MODE');

  const allowedLogin = await login(allowedEmail);
  assert.equal(allowedLogin.response.status, 200);
  const allowedState = await fetch(`${base}/api/state`, { headers: { Cookie: allowedLogin.cookie } });
  assert.equal(allowedState.status, 200);

  const deactivate = await fetch(`${base}/api/admin/maintenance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminLogin.cookie },
    body: JSON.stringify({ active: false, allowedEmails: [] })
  });
  assert.equal(deactivate.status, 200);
  const blockedLoginAgain = await login(blockedEmail);
  assert.equal(blockedLoginAgain.response.status, 200);
});
