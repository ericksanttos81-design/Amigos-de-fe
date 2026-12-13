const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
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
  let server = createServer({ usersFilePath, supabaseEnabled: false });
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
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  const restartedCookie = await login(userEmail);
  const stateResponse = await fetch(`${url()}/api/state`, { headers: { Cookie: restartedCookie } });
  assert.equal((await stateResponse.json()).balance, 29.91);
  assert.equal((await submit(restartedCookie, '30,00', 'request-1')).status, 200);
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(persisted.users[userEmail].withdrawals.length, 3);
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
  let loseResponse = true;
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_solicitar_saque_simulado') {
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
    if (table === 'amigos_usuarios' && options.method === 'GET') return new Response(JSON.stringify([row]));
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') return new Response('[]');
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({ usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl });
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
  const submit = () => fetch(`${baseUrl}/api/withdrawals`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: '30,00', requestId: 'lost-response' })
  });
  assert.equal((await submit()).status, 503);
  const retried = await submit();
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).balance, 20);
  assert.equal(row.user_data.withdrawals.length, 1);
  assert.equal(row.user_data.state.balance, 20);
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(persisted.users[email].state.balance, 20);
});
