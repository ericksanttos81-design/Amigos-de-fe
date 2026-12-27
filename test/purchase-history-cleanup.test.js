const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID, scryptSync } = require('node:crypto');
const { createServer, createInitialState } = require('../server');

for (const storage of ['local', 'supabase']) {
  test(`limpeza em lotes preserva compras e financeiro (${storage})`, async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-history-cleanup-'));
    const usersFilePath = path.join(directory, 'users.json');
    const password = 'senha-de-teste';
    const salt = Buffer.alloc(16, 3);
    const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
    const adminEmail = 'ericksanttos81@gmail.com';
    const email = 'owner@example.test';
    const key = 'chave-de-teste-com-32-caracteres-ou-mais';
    const purchase = (id, status, extra = {}) => ({
      id, status, date: '2020-01-01', unitValue: 5, quantity: 1, ...extra
    });
    const state = createInitialState();
    state.balance = 42;
    state.positionPurchases = [
      ...Array.from({ length: 53 }, (_, n) => purchase(`old-${n}`, n % 2 ? 'rejeitado' : 'aprovado')),
      purchase('pending', 'pendente'),
      purchase('already', 'aprovado'),
      purchase('recent-date', 'aprovado', { date: new Date().toISOString().slice(0, 10) }),
      purchase('recent-approval', 'aprovado', { approvedAt: Date.now() }),
      purchase('invalid-date', 'rejeitado', { date: '2020-02-31' }),
      purchase('bonus', 'aprovado', { source: 'referral_bonus' })
    ];
    const users = {
      [adminEmail]: { email: adminEmail, name: 'ADM', role: 'admin', adminAccessProvisioned: true,
        accountGeneration: randomUUID(), passwordHash, state: createInitialState() },
      [email]: { email, name: 'Pessoa', accountGeneration: randomUUID(), passwordHash,
        deletedPurchaseHistoryIds: ['already'], state }
    };
    const original = structuredClone(users[email]);
    const cash = [{ id: 'existing', type: 'entrada', amount_cents: 50000 }];
    const rows = new Map(Object.values(users).map((user) => [user.email,
      { email: user.email, name: user.name, user_data: structuredClone(user) }]));
    let busy = storage === 'supabase';
    let unavailable = storage === 'supabase';
    let rpcCalls = 0;
    let now = Date.now();
    const plans = new Map();
    const fetchImpl = async (input, options) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/amigos_usuarios') && options.method === 'GET') {
        return new Response(JSON.stringify([...rows.values()]), { status: 200 });
      }
      if (url.pathname.endsWith('/rpc/amigos_reservar_lote_historico_compras')) {
        assert.ok(options.signal instanceof AbortSignal);
        const request = JSON.parse(options.body);
        if (!plans.has(request.p_slot)) {
          plans.set(request.p_slot, { cutoff: request.p_cutoff, groups: request.p_groups });
        }
        return new Response(JSON.stringify(plans.get(request.p_slot)), { status: 200 });
      }
      if (url.pathname.endsWith('/rpc/amigos_limpar_historico_compras')) {
        assert.ok(options.signal instanceof AbortSignal);
        rpcCalls++;
        if (unavailable) {
          unavailable = false;
          return new Response('unavailable', { status: 503 });
        }
        if (busy) {
          busy = false;
          return new Response(JSON.stringify({ busy: true }), { status: 200 });
        }
        const request = JSON.parse(options.body);
        assert.equal(request.p_email, email);
        assert.equal(request.p_generation, original.accountGeneration);
        assert.ok(request.p_candidates.length <= 50);
        const user = rows.get(email).user_data;
        const deletedIds = [...user.deletedPurchaseHistoryIds];
        const hiddenIds = [];
        for (const candidate of request.p_candidates) {
          const matches = user.state.positionPurchases.filter((item) => item.id === candidate.id);
          if (matches.length === 1 && JSON.stringify(matches[0]) === JSON.stringify(candidate) &&
              ['aprovado', 'rejeitado'].includes(matches[0].status) && !deletedIds.includes(candidate.id)) {
            deletedIds.push(candidate.id);
            hiddenIds.push(candidate.id);
          }
        }
        user.deletedPurchaseHistoryIds = deletedIds;
        return new Response(JSON.stringify({ busy: false, deletedIds, hiddenIds }), { status: 200 });
      }
      if (options.method === 'GET') return new Response('[]', { status: 200 });
      throw new Error(`Chamada Supabase inesperada: ${options.method} ${url.pathname}`);
    };
    await fs.writeFile(usersFilePath, JSON.stringify({ users, cashPurchaseEntries: cash, cashHistoryInUsers: true }));
    const options = {
      usersFilePath, purchaseHistoryCleanupIntervalMinutes: 30, purchaseHistoryRetentionDays: 30,
      purchaseHistoryCleanupKey: key, purchaseHistoryCleanupNow: () => now,
      ...(storage === 'local' ? { supabaseEnabled: false } : {
        supabaseUrl: 'https://supabase.example.test', supabaseSecretKey: 'test-secret', fetchImpl
      })
    };
    let server = createServer(options);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await fs.rm(directory, { recursive: true, force: true });
    });
    const base = () => `http://127.0.0.1:${server.address().port}`;
    const cleanup = (headers = {}) => fetch(`${base()}/api/admin/purchases/history/cleanup`, {
      method: 'POST', headers
    });
    assert.equal((await cleanup()).status, 403);
    assert.equal((await cleanup({ Authorization: 'Bearer chave-errada' })).status, 403);
    const login = async (loginEmail = adminEmail) => {
      const response = await fetch(`${base()}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: loginEmail, password }) });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';', 1)[0];
    };
    let cookie = await login();
    assert.equal((await cleanup({ Cookie: await login(email) })).status, 403);
    if (storage === 'supabase') {
      assert.equal((await cleanup({ Cookie: cookie })).status, 503);
      const locked = await cleanup({ Cookie: cookie });
      assert.equal(locked.status, 503);
      assert.equal((await locked.json()).code, 'PURCHASE_HISTORY_CLEANUP_BUSY');
    } else {
      const rename = fs.rename;
      try {
        fs.rename = async () => { throw new Error('Falha simulada ao salvar'); };
        assert.equal((await cleanup({ Cookie: cookie })).status, 503);
      } finally {
        fs.rename = rename;
      }
      assert.deepEqual(JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users[email], original);
    }
    assert.deepEqual(await (await cleanup({ Authorization: `Bearer ${key}` })).json(), { hidden: 50, busy: 0 });
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = createServer(options);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cookie = await login();
    assert.deepEqual(await (await cleanup({ Cookie: cookie })).json(), { hidden: 0, busy: 0 });
    now += 30 * 60 * 1000;
    assert.deepEqual(await (await cleanup({ Cookie: cookie })).json(), { hidden: 3, busy: 0 });
    assert.deepEqual(await (await cleanup({ Cookie: cookie })).json(), { hidden: 0, busy: 0 });
    const stored = storage === 'local'
      ? JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users[email]
      : rows.get(email).user_data;
    assert.deepEqual(stored.state, original.state);
    assert.deepEqual(stored.deletedPurchaseHistoryIds, ['already', ...Array.from({ length: 53 }, (_, n) => `old-${n}`)]);
    if (storage === 'local') {
      assert.deepEqual(JSON.parse(await fs.readFile(usersFilePath, 'utf8')).cashPurchaseEntries, cash);
    } else {
      assert.equal(rpcCalls, 6);
    }
  });
}

test('temporizador usa os intervalos configurados', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-history-timer-'));
    const original = global.setInterval;
    const delays = [];
    global.setInterval = (callback, delay, ...args) => {
      delays.push(delay);
      return original(callback, delay, ...args);
    };
    try {
      for (const minutes of [30, undefined]) {
        const server = createServer({ supabaseEnabled: false, usersFilePath: path.join(directory, `${minutes}.json`),
          ...(minutes === undefined ? {} : { purchaseHistoryCleanupIntervalMinutes: minutes }) });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
      assert.deepEqual(delays, [30 * 60 * 1000, 60 * 60 * 1000]);
    } finally {
      global.setInterval = original;
      await fs.rm(directory, { recursive: true, force: true });
    }
});

test('configuração aceita apenas os intervalos previstos', () => {
  assert.throws(() => createServer({ supabaseEnabled: false, purchaseHistoryCleanupIntervalMinutes: 10 }), /30 ou 60/);
  assert.throws(() => createServer({ supabaseEnabled: false, purchaseHistoryRetentionDays: 0 }), /RETENTION_DAYS/);
  assert.throws(() => createServer({ supabaseEnabled: false, purchaseHistoryCleanupKey: 'curta' }), /32 caracteres/);
});

test('lixeira libera o botão quando não há confirmação', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const handler = html.match(/document\.querySelector\('#admin-processed-body'\)\.addEventListener\('click', async \(event\) => \{[\s\S]*?\n    \}\);/);
    assert.ok(handler, file);
    const button = { disabled: false, dataset: { deletePurchaseId: 'purchase', deletePurchaseEmail: 'owner%40example.test' } };
    const message = { dataset: {}, textContent: '' };
    let callback;
    let timeoutCallback;
    let cleared = false;
    const table = { addEventListener: (event, listener) => { callback = listener; } };
    vm.runInNewContext(handler[0], {
      document: { querySelector: () => table }, confirm: () => true, AbortController,
      adminMessage: message,
      setTimeout: (fn, delay) => { assert.equal(delay, 15000); timeoutCallback = fn; return 1; },
      clearTimeout: () => { cleared = true; },
      request: async (url, options) => {
        timeoutCallback();
        assert.equal(options.signal.aborted, true);
        const error = new Error('timeout');
        error.name = 'AbortError';
        throw error;
      }
    });
    await callback({ target: { closest: () => button } });
    assert.equal(button.disabled, false);
    assert.equal(cleared, true);
    assert.match(message.textContent, /Atualize o painel/);
  }
});
