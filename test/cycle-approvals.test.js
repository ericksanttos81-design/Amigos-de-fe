const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomBytes, scryptSync } = require('node:crypto');
const { createServer, createInitialState, startPosition } = require('../server');

const adminEmail = 'ericksanttos81@gmail.com';
const userEmail = 'ciclos@example.com';
const password = 'senha-segura-1';

function makeUsers() {
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const admin = { name: 'ADM', email: adminEmail, passwordHash, role: 'admin', adminAccessProvisioned: true, state: createInitialState() };
  const state = createInitialState();
  state.balance = 12.5;
  state.positionPurchases = [
    { id: 'five', date: '2026-01-01', unitValue: 5, quantity: 3, status: 'pendente' },
    { id: 'two', date: '2026-01-01', unitValue: 5, quantity: 2, status: 'pendente' },
    { id: 'single', date: '2026-01-01', unitValue: 5, quantity: 1, status: 'pendente' },
    { id: 'ten', date: '2026-01-01', unitValue: 10, quantity: 2, status: 'pendente' },
    { id: 'legacy', date: '2025-01-01', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1 }
  ];
  return { [adminEmail]: admin, [userEmail]: { name: 'Pessoa', email: userEmail, passwordHash, state } };
}

async function login(url, email) {
  const response = await fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie').split(';', 1)[0];
}

test('compras novas aguardam dois compradores distintos e geram uma recompra consolidada', async (context) => {
  for (const automatic of [false, true]) {
    for (const quantity of [1, 2, 3]) {
      await context.test(`${automatic ? 'automático' : 'manual'}: ${quantity} posição(ões)`, async (scenario) => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-consolidated-'));
        const usersFilePath = path.join(directory, 'users.json');
        const users = makeUsers();
        const makeState = (purchases) => ({ ...createInitialState(), positionPurchases: purchases });
        const pending = (id, amount = 1) => ({ id, unitValue: 5, quantity: amount, status: 'pendente' });
        users[userEmail].state = makeState([pending('main', quantity)]);
        for (const [email, purchases] of [
          ['buyer-b@example.com', [pending('b1'), pending('b2')]],
          ['buyer-c@example.com', [pending('c1')]]
        ]) {
          users[email] = { email, name: email, passwordHash: users[userEmail].passwordHash, state: makeState(purchases) };
        }
        await fs.writeFile(usersFilePath, JSON.stringify({ users }));
        const server = createServer({ usersFilePath, supabaseEnabled: false });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        scenario.after(async () => {
          await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
          await fs.rm(directory, { recursive: true, force: true });
        });
        const url = `http://127.0.0.1:${server.address().port}`;
        const adminCookie = await login(url, adminEmail);
        const userCookie = await login(url, userEmail);
        const get = async (route, cookie = adminCookie) => {
          const response = await fetch(`${url}${route}`, { headers: { Cookie: cookie } });
          assert.equal(response.status, 200);
          return response.json();
        };
        const post = (route, body) => fetch(`${url}${route}`, {
          method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const approve = (id) => post(`/api/admin/purchases/${id}/status`, { status: 'aprovado' });
        if (automatic) assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
        assert.equal((await approve('main')).status, 200);
        let overview = await get('/api/admin/overview');
        let entry = overview.queueList[5].find((item) => item.purchaseId === 'main');
        assert.equal(overview.queueList[5].filter((item) => item.purchaseId === 'main').length, 1);
        assert.equal(entry.repurchaseReady, false);
        assert.equal((await get('/api/state', userCookie)).balance, 0);
        const decision = {
          email: userEmail, sourceType: 'purchase', sourceId: 'main',
          positionIndex: 0, approvedAt: entry.approvedAt
        };
        assert.equal((await post('/api/admin/cycle-positions/approve', {
          email: userEmail, purchaseId: 'main', positionIndex: 0, approvedAt: entry.approvedAt
        })).status, 409);
        assert.equal((await post('/api/admin/cycle-repurchases/approve', decision)).status, 409);
        assert.equal((await approve('b1')).status, 200);
        assert.equal((await approve('b2')).status, 200);
        overview = await get('/api/admin/overview');
        entry = overview.queueList[5].find((item) => item.purchaseId === 'main');
        assert.equal(entry.repurchaseReady, false);
        assert.equal((await get('/api/state', userCookie)).balance, 0);
        assert.equal((await approve('c1')).status, 200);
        if (!automatic) {
          const decisions = await Promise.all([
            post('/api/admin/cycle-repurchases/approve', decision),
            post('/api/admin/cycle-repurchases/approve', decision)
          ]);
          assert.deepEqual(decisions.map((response) => response.status), [200, 200]);
          assert.deepEqual((await Promise.all(decisions.map((response) => response.json())))
            .map((result) => result.duplicate).sort(), [false, true]);
        } else {
          for (let attempt = 0; attempt < 100; attempt += 1) {
            if ((await get('/api/state', userCookie)).balance === quantity * 5) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        const state = await get('/api/state', userCookie);
        assert.equal(state.balance, quantity * 5);
        const reentries = state.cycleReentries.filter((item) => item.sourceId === 'main');
        assert.equal(reentries.length, 1);
        assert.equal(reentries[0].quantity, quantity);
        overview = await get('/api/admin/overview');
        assert.equal(overview.queueList[5].filter((item) => item.purchaseId === reentries[0].id).length, 1);
        assert.equal(overview.queueList[5].at(-1).purchaseId, reentries[0].id);
      });
    }
  }
});

test('etapa 3 automática bloqueia e o pagamento declarado inicia uma única vaga', async (context) => {
  for (const quantity of [1, 2, 3]) {
    await context.test(`${quantity} posição(ões)`, async (scenario) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-stage3-checkout-'));
      const usersFilePath = path.join(directory, 'users.json');
      const users = makeUsers();
      const state = users[userEmail].state;
      state.balance = quantity * 5;
      state.positionPurchases = [{
        id: 'initial', unitValue: 5, quantity, status: 'aprovado', approvedAt: 1,
        balanceCredited: false, consolidatedQueue: true, cycleApprovals: [0], cycleDepartures: [0]
      }];
      state.cycleReentries = [{
        id: 'repurchase', sourceType: 'purchase', sourceId: 'initial', sourcePositionIndex: 0,
        unitValue: 5, quantity, approvedAt: 2, cycleApproved: false
      }];
      const checkout = `https://example.test/checkout-${quantity}`;
      await fs.writeFile(usersFilePath, JSON.stringify({
        users, paymentPlans: { [5 * quantity]: { checkout_url: checkout } }
      }));
      const server = createServer({ usersFilePath, cashFilePath: path.join(directory, 'cash.json'), supabaseEnabled: false });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      scenario.after(async () => {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await fs.rm(directory, { recursive: true, force: true });
      });
      const url = `http://127.0.0.1:${server.address().port}`;
      const admin = await login(url, adminEmail);
      const user = await login(url, userEmail);
      const post = (cookie, route, body) => fetch(`${url}${route}`, {
        method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const get = async (cookie, route) => {
        const response = await fetch(`${url}${route}`, { headers: { Cookie: cookie } });
        assert.equal(response.status, 200);
        return response.json();
      };
      const waitFor = async (check) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const value = await check();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.fail('A automação não atingiu o estado esperado.');
      };
      const stage3 = { email: userEmail, entryId: 'repurchase', approvedAt: 2 };
      assert.equal((await post(admin, '/api/admin/cycle-stage3/approve', stage3)).status, 409);
      assert.equal((await post(admin, '/api/admin/cash/automatic', { enabled: true })).status, 200);
      await waitFor(async () => (await get(admin, '/api/admin/cash')).automaticStatus.includes('Saldo insuficiente'));
      assert.equal((await get(user, '/api/state')).balance, 5 * quantity);
      assert.equal((await post(admin, '/api/admin/cash', {
        type: 'entrada', amount: String(10 * quantity), description: 'Aporte',
        occurredAt: '2026-01-02T00:00:00.000Z'
      })).status, 201);
      const locked = await waitFor(async () => {
        const value = await get(user, '/api/state');
        return value.depositLock.stage3Checkout && value;
      });
      assert.equal(locked.balance, 10 * quantity);
      assert.equal(locked.depositLock.amount, 5 * quantity);
      assert.equal((await fetch(`${url}/api/queues`, { headers: { Cookie: user } })).status, 423);
      assert.equal((await get(user, `/api/payment-plans/${5 * quantity}?unitValue=5`)).paymentPlan.checkout_url, checkout);
      assert.equal((await post(user, '/api/positions', {
        amount: quantity, positionValue: 5, confirmationId: 'without-declaration'
      })).status, 409);
      const declare = (id) => post(user, '/api/positions', {
        amount: quantity, positionValue: 5, confirmationId: id, requireCheckout: true, unlockDeclaration: true
      });
      const first = await declare('payment-1');
      assert.equal(first.status, 201);
      assert.equal((await declare('payment-2')).status, 200);
      let blocked = await get(user, '/api/state');
      let pending = blocked.positionPurchases.filter((item) => item.cycleUnlockBlockId === locked.manualCycleBlock.id);
      assert.equal(pending.length, 1);
      assert.equal(pending[0].quantity, 1);
      assert.equal(pending[0].paymentQuantity, quantity);
      if (quantity === 2) {
        assert.equal((await post(admin, `/api/admin/purchases/${pending[0].id}/status`, { status: 'rejeitado' })).status, 200);
        assert.equal((await get(user, '/api/state')).depositLock.active, true);
        assert.equal((await declare('payment-1')).status, 409);
        assert.equal((await declare('payment-3')).status, 201);
        blocked = await get(user, '/api/state');
        pending = blocked.positionPurchases.filter((item) =>
          item.cycleUnlockBlockId === locked.manualCycleBlock.id && item.status === 'pendente');
      }
      const overview = await get(admin, '/api/admin/overview');
      const request = overview.users.find((item) => item.email === userEmail).purchases.find((item) => item.id === pending[0].id);
      assert.equal(request.totalValue, 5 * quantity);
      const decisions = await Promise.all([
        post(admin, `/api/admin/purchases/${pending[0].id}/status`, { status: 'aprovado' }),
        post(admin, `/api/admin/purchases/${pending[0].id}/status`, { status: 'aprovado' })
      ]);
      assert.deepEqual(decisions.map((response) => response.status), [200, 200]);
      const unlocked = await get(user, '/api/state');
      assert.equal(unlocked.depositLock.active, false);
      assert.equal(unlocked.balance, 10 * quantity);
      assert.equal(unlocked.positionPurchases.find((item) => item.id === pending[0].id).consolidatedQueue, true);
      const queues = await get(user, '/api/queues');
      assert.equal(queues[5].length, 2);
      assert.equal(queues[5].at(-1).purchasedPositions, 1);
      assert.equal(queues[5][0].entryType, 'reentry');
      assert.equal((await post(admin, '/api/admin/cycle-stage3/approve', stage3)).status, 200);
      assert.equal((await get(user, '/api/state')).balance, 10 * quantity);
      const current = await get(admin, '/api/admin/overview');
      const next = current.queueList[5].find((item) => item.purchaseId === pending[0].id);
      assert.equal((await post(admin, '/api/admin/cycle-positions/delete', {
        email: userEmail, sourceType: 'purchase', sourceId: next.purchaseId, positionIndex: 0, approvedAt: next.approvedAt
      })).status, 200);
      assert.equal((await get(user, '/api/queues'))[5].length, 1);
    });
  }
});

test('etapa 3 acompanha a recompra criada pela etapa 2 manual ou automática', async (context) => {
  for (const automatic of [false, true]) {
    await context.test(automatic ? 'recompra automática' : 'recompra manual', async (scenario) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-stage3-chain-'));
      const usersFilePath = path.join(directory, 'users.json');
      const users = makeUsers();
      users[userEmail].state = {
        ...createInitialState(), positionPurchases: [{ id: 'main', unitValue: 5, quantity: 3, status: 'pendente' }]
      };
      for (const [email, id] of [['one@example.com', 'one'], ['two@example.com', 'two']]) {
        users[email] = { email, name: email, passwordHash: users[userEmail].passwordHash,
          state: { ...createInitialState(), positionPurchases: [{ id, unitValue: 5, quantity: 1, status: 'pendente' }] } };
      }
      await fs.writeFile(usersFilePath, JSON.stringify({
        users, paymentPlans: { 15: { checkout_url: 'https://example.test/15' } },
        cashPurchaseEntries: [{ id: 'seed', type: 'entrada', amount_cents: 3000, description: 'Aporte',
          occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
      }));
      const server = createServer({ usersFilePath, cashFilePath: path.join(directory, 'cash.json'), supabaseEnabled: false });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      scenario.after(async () => {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await fs.rm(directory, { recursive: true, force: true });
      });
      const url = `http://127.0.0.1:${server.address().port}`;
      const admin = await login(url, adminEmail);
      const user = await login(url, userEmail);
      const post = (route, body) => fetch(`${url}${route}`, {
        method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const get = async (route, cookie) => {
        const response = await fetch(`${url}${route}`, { headers: { Cookie: cookie } });
        assert.equal(response.status, 200);
        return response.json();
      };
      if (automatic) assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
      for (const id of ['main', 'one', 'two']) {
        assert.equal((await post(`/api/admin/purchases/${id}/status`, { status: 'aprovado' })).status, 200);
      }
      if (!automatic) {
        const overview = await get('/api/admin/overview', admin);
        const entry = overview.queueList[5].find((item) => item.purchaseId === 'main');
        assert.equal((await post('/api/admin/cycle-repurchases/approve', {
          email: userEmail, sourceType: 'purchase', sourceId: 'main', positionIndex: 0, approvedAt: entry.approvedAt
        })).status, 200);
        assert.equal((await get('/api/state', user)).balance, 15);
        assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
      }
      let state;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        state = await get('/api/state', user);
        if (state.depositLock.stage3Checkout) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(state.depositLock.stage3Checkout, true);
      assert.equal(state.balance, 30);
      assert.equal(state.cycleReentries.length, 2);
      assert.equal(state.cycleReentries[0].quantity, 3);
      assert.equal(state.cycleReentries[0].stage3Approved, true);
      assert.equal(state.cycleReentries[1].sourceType, 'reentry');
      assert.equal(state.cycleReentries[1].sourceId, state.cycleReentries[0].id);
      assert.equal(state.cycleReentries[1].quantity, 3);
    });
  }
});

test('etapa 3 sem caixa não impede outras recompras elegíveis', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-stage3-wait-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state = {
    ...createInitialState(), balance: 15,
    positionPurchases: [{ id: 'large', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 1,
      balanceCredited: false, consolidatedQueue: true, cycleApprovals: [0], cycleDepartures: [0] }],
    cycleReentries: [{ id: 'waiting', sourceType: 'purchase', sourceId: 'large', sourcePositionIndex: 0,
      unitValue: 5, quantity: 3, approvedAt: 2, cycleApproved: false }]
  };
  for (const [email, id, approvedAt] of [
    ['buyer@example.com', 'eligible', 3], ['later-a@example.com', 'later-a', 4], ['later-b@example.com', 'later-b', 5]
  ]) {
    users[email] = { email, name: email, passwordHash: users[userEmail].passwordHash,
      state: { ...createInitialState(), positionPurchases: [{ id, unitValue: 5, quantity: 1, status: 'aprovado',
        approvedAt, balanceCredited: false, consolidatedQueue: true }] } };
  }
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, cashAutomaticEnabled: true,
    paymentPlans: { 5: { checkout_url: 'https://example.test/5' }, 15: { checkout_url: 'https://example.test/15' } },
    cashPurchaseEntries: [{ id: 'seed', type: 'entrada', amount_cents: 500, description: 'Aporte',
      occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
  }));
  const server = createServer({ usersFilePath, cashFilePath: path.join(directory, 'cash.json'), supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const buyerCookie = await login(url, 'buyer@example.com');
  let state;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await fetch(`${url}/api/state`, { headers: { Cookie: buyerCookie } });
    state = await response.json();
    if (state.balance === 5) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(state.balance, 5);
  assert.equal(state.cycleReentries.filter((entry) => entry.sourceId === 'eligible').length, 1);
  const ownerCookie = await login(url, userEmail);
  const owner = await (await fetch(`${url}/api/state`, { headers: { Cookie: ownerCookie } })).json();
  assert.equal(owner.balance, 15);
  assert.equal(owner.cycleReentries[0].stage3Approved, undefined);
  const adminCookie = await login(url, adminEmail);
  assert.equal((await fetch(`${url}/api/admin/cash`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'entrada', amount: '10', description: 'Aporte',
      occurredAt: '2026-01-02T00:00:00.000Z' })
  })).status, 201);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    state = await (await fetch(`${url}/api/state`, { headers: { Cookie: buyerCookie } })).json();
    if (state.depositLock.stage3Checkout) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(state.balance, 10);
  assert.equal(state.depositLock.stage3Checkout, true);
  assert.equal((await (await fetch(`${url}/api/state`, { headers: { Cookie: ownerCookie } })).json()).balance, 15);
});

test('impede decisões simultâneas da mesma compra, inclusive após atualização do painel', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const renderStart = html.indexOf('    const adminPurchaseDecisionsInProgress = new Set();');
    const renderEnd = html.indexOf('    function renderAdminOverview(', renderStart);
    const decisionStart = html.indexOf('    async function atualizarStatusCompra(');
    const decisionEnd = html.indexOf('    const adminCyclesTab', decisionStart);
    assert.ok(renderStart !== -1 && renderEnd !== -1 && decisionStart !== -1 && decisionEnd !== -1);

    const feedback = { style: {} };
    const cell = { querySelector: () => feedback };
    const buttons = ['aprovado', 'rejeitado'].map((status) => ({
      disabled: false,
      getAttribute: () => `atualizarStatusCompra('order-1', '${status}')`,
      closest: () => cell
    }));
    let resolveRequest;
    let rejectRequest;
    let calls = 0;
    const context = {
      document: { querySelectorAll: () => buttons },
      request: () => {
        calls += 1;
        return new Promise((resolve, reject) => {
          resolveRequest = resolve;
          rejectRequest = reject;
        });
      },
      loadAdminOverview: async () => {},
      purchaseCash: { hidden: true },
      adminMessage: { dataset: {} },
      console: { error() {} }
    };
    vm.createContext(context);
    vm.runInContext(`${html.slice(renderStart, renderEnd)}\n${html.slice(decisionStart, decisionEnd)}`, context);
    const first = context.atualizarStatusCompra('order-1', 'aprovado');
    await context.atualizarStatusCompra('order-1', 'rejeitado');
    assert.equal(calls, 1);
    assert.ok(buttons.every((button) => button.disabled));
    const rendered = context.renderPurchaseAction({ id: 'order-1', status: 'pendente' });
    assert.equal((rendered.match(/ disabled/g) || []).length, 2);
    assert.match(rendered, />Recusar<\/button>/);
    resolveRequest({ userBalance: 0 });
    await first;
    assert.ok(buttons.every((button) => !button.disabled));
    assert.doesNotMatch(context.renderPurchaseAction({ id: 'order-1' }), / disabled/);
    const retry = context.atualizarStatusCompra('order-1', 'aprovado');
    rejectRequest(new Error('Falha de rede'));
    await retry;
    assert.equal(calls, 2);
    assert.equal(context.adminMessage.dataset.status, 'error');
    assert.ok(buttons.every((button) => !button.disabled));
  }
});

test('seletores de compra e ciclos mantêm as filas de R$ 5 e R$ 10 separadas', async () => {
  const html = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const clickStart = html.indexOf("    buyDialog.querySelectorAll('[data-position-value]').forEach");
  const clickEnd = html.indexOf('    positionQuantityChoices.forEach', clickStart);
  assert.ok(clickStart !== -1 && clickEnd !== -1);
  const choices = [5, 10].map((value) => ({
    dataset: { positionValue: String(value) },
    addEventListener(event, callback) { this.click = callback; }
  }));
  const opened = [];
  vm.runInNewContext(html.slice(clickStart, clickEnd), {
    buyDialog: { querySelectorAll: () => choices },
    showPositionQuantity: (value) => opened.push(value)
  });
  choices.forEach((choice) => choice.click());
  assert.deepEqual(opened, [5, 10]);

  const filterStart = html.indexOf('    function selectedCycleOverview(overview) {');
  const filterEnd = html.indexOf('    function renderAdminCycles(overview) {', filterStart);
  assert.ok(filterStart !== -1 && filterEnd !== -1);
  const makeFilter = vm.runInNewContext(`(adminSelectedCycle) => { ${html.slice(filterStart, filterEnd)}; return selectedCycleOverview; }`);
  const overview = {
    users: [{ email: 'five@example.com' }, { email: 'ten@example.com' }, { email: 'both@example.com' }],
    queueList: { 5: [{ email: 'five@example.com' }], 10: [{ email: 'ten@example.com' }] },
    cycleQueueList: {
      5: [{ email: 'FIVE@example.com' }, { email: 'both@example.com' }],
      10: [{ email: 'ten@example.com' }, { email: 'both@example.com' }]
    }
  };
  const five = makeFilter(5)(overview);
  const ten = makeFilter(10)(overview);
  assert.deepEqual(Array.from(five.users, (user) => user.email), ['five@example.com', 'both@example.com']);
  assert.deepEqual(Array.from(ten.users, (user) => user.email), ['ten@example.com', 'both@example.com']);
  assert.equal(five.cycleQueueList[10].length, 0);
  assert.equal(ten.cycleQueueList[5].length, 0);
  assert.equal(overview.cycleQueueList[5].length, 2);
  assert.equal(overview.cycleQueueList[10].length, 2);
});

test('compras de R$ 10 aceitam uma a três posições e Pix de R$ 30 persiste', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-purchases-'));
  const usersFilePath = path.join(directory, 'users.json');
  const cashFilePath = path.join(directory, 'cash.json');
  const users = makeUsers();
  for (const quantity of [1, 2, 3]) {
    const email = `ten-${quantity}@example.com`;
    const state = createInitialState();
    startPosition(state, new Date(), quantity, 10, `ten-${quantity}`);
    users[email] = { name: email, email, passwordHash: users[userEmail].passwordHash, state };
  }
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let server = createServer({ usersFilePath, cashFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  const userCookie = await login(url(), 'ten-1@example.com');
  const get = (route, cookie) => fetch(`${url()}${route}`, { headers: { Cookie: cookie } });
  const post = (route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let overview = await (await get('/api/admin/overview', adminCookie)).json();
  assert.ok(overview.extraPaymentPlans.some((plan) => plan.unitValue === 30));
  assert.deepEqual((await (await get('/api/payment-plans/30', userCookie)).json()).paymentPlan,
    { amount: 30, qrCodeSrc: '', copyPasteCode: '' });
  const plans = Object.fromEntries([5, 10, 15, 20, 25, 30].map((amount) =>
    [amount, { qrCodeSrc: `https://example.com/${amount}.png`, copyPasteCode: `pix-${amount}` }]));
  assert.equal((await post('/api/admin/payment-plans', { paymentPlans: plans })).status, 200);
  const oldPlans = { ...plans };
  delete oldPlans[30];
  assert.equal((await post('/api/admin/payment-plans', { paymentPlans: oldPlans })).status, 200);
  for (const quantity of [1, 2, 3]) {
    assert.equal((await post(`/api/admin/purchases/ten-${quantity}/status`, { status: 'aprovado' })).status, 200);
  }
  const queues = await (await get('/api/queues', userCookie)).json();
  assert.deepEqual(queues[10].map((entry) => entry.purchasedPositions), [1, 2, 2, 3, 3, 3]);
  assert.equal(queues[5].length, 1);
  const cash = await (await get('/api/admin/cash', adminCookie)).json();
  assert.deepEqual(cash.entries.filter((entry) => entry.type === 'entrada').map((entry) => entry.amount_cents).sort((a, b) => a - b),
    [1000, 2000, 3000]);
  overview = await (await get('/api/admin/overview', adminCookie)).json();
  assert.equal(overview.queueList[10].length, 6);
  await close();
  server = createServer({ usersFilePath, cashFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  const newUserCookie = await login(url(), 'ten-1@example.com');
  assert.deepEqual((await (await get('/api/payment-plans/30', newUserCookie)).json()).paymentPlan,
    { amount: 30, ...plans[30] });
  assert.equal((await (await get('/api/admin/overview', adminCookie)).json()).queueList[10].length, 6);
});

test('controle do automático de R$ 10 funciona independentemente do botão de R$ 5', async () => {
  const html = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const start = html.indexOf("    cashAutomatic.addEventListener('click'");
  const end = html.indexOf("    cashResetTests.addEventListener('click'", start);
  assert.ok(start !== -1 && end !== -1);
  const button = () => ({
    listeners: {}, disabled: false, pressed: 'false',
    addEventListener(event, callback) { this.listeners[event] = callback; },
    getAttribute() { return this.pressed; }
  });
  const five = button();
  const ten = button();
  const calls = [];
  let confirmed = false;
  const context = {
    cashAutomatic: five, cashAutomaticTen: ten, cashResetTests: button(),
    purchaseCashSaving: false, purchaseCashLoading: false, tenCashSeparated: false,
    purchaseCashMessage: {}, confirm: () => confirmed,
    request: async (...args) => { calls.push(args); }, loadPurchaseCash: async () => true
  };
  vm.runInNewContext(html.slice(start, end), context);
  assert.equal(typeof ten.listeners.click, 'function');
  await ten.listeners.click();
  assert.equal(calls.length, 0);
  confirmed = true;
  await ten.listeners.click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/admin/cash/automatic-ten');
  assert.deepEqual(JSON.parse(calls[0][1].body), { enabled: true });
});

test('Caixa Geral apresenta saldo, entradas, saídas e histórico do automático', async () => {
  const html = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const start = html.indexOf('    async function loadCashHistory() {');
  const end = html.indexOf('    async function saveCashEntry(', start);
  assert.ok(start !== -1 && end !== -1);
  const totals = {};
  const history = [];
  const entries = [{ type: 'saida', amount_cents: 1000, description: 'Ciclo de R$ 10' }];
  const context = {
    cashHistoryMessage: {}, cashEntryTotal: {}, cashHistoryWrap: {}, cashHistoryEmpty: {}, cashHistoryBody: {},
    document: { querySelector: () => totals },
    request: async () => ({ entries, totalEntriesCents: '3000', totalExitsCents: '1000' }),
    renderCashRows: (body, rows) => history.push(...rows),
    formatCashCents: (value) => `${value} centavos`
  };
  const load = vm.runInNewContext(`(${html.slice(start, end).trim()})`, context);
  await load();
  assert.match(totals.textContent, /Saldo: 2000 centavos/);
  assert.match(totals.textContent, /Entradas: 3000 centavos/);
  assert.match(totals.textContent, /Saídas: 1000 centavos/);
  assert.equal(history[0].description, 'Ciclo de R$ 10');
});

test('reserva separada de R$ 10 começa zerada, protege o ciclo de R$ 5 e persiste', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-cash-'));
  const usersFilePath = path.join(directory, 'users.json');
  const cashFilePath = path.join(directory, 'cash.json');
  const users = makeUsers();
  users[userEmail].state = createInitialState();
  users[userEmail].state.positionPurchases = [
    { id: 'five-active', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false }
  ];
  const tenEmail = 'ten-cash@example.com';
  const tenState = createInitialState();
  tenState.positionPurchases = [
    { id: 'old-ten', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 2, balanceCredited: false },
    { id: 'new-ten', unitValue: 10, quantity: 2, status: 'pendente' }
  ];
  users[tenEmail] = { name: 'Dez', email: tenEmail, passwordHash: users[userEmail].passwordHash, state: tenState };
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, cashPurchaseEntries: [{ id: 'historical-ten', type: 'entrada', amount_cents: 1000,
      cycleUnitValue: 10, description: 'Compra antiga', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
  }));
  let server = createServer({ usersFilePath, cashFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let cookie = await login(url(), adminEmail);
  const get = (route) => fetch(`${url()}${route}`, { headers: { Cookie: cookie } }).then((response) => response.json());
  const post = (route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('A automação não atingiu o estado esperado.');
  };
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: true })).status, 200);
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: false })).status, 200);
  assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
  await waitFor(async () => (await get('/api/admin/cash')).totalExitsCents === '500');
  assert.equal((await post('/api/admin/purchases/new-ten/status', { status: 'aprovado' })).status, 200);
  assert.equal((await post('/api/admin/purchases/new-ten/status', { status: 'aprovado' })).status, 200);
  let cash = await waitFor(async () => {
    const value = await get('/api/admin/cash');
    return value.tenEntriesCents === '2000' && value.automaticStatus.includes('Saldo insuficiente') && value;
  });
  assert.equal(cash.tenExitsCents, '0');
  assert.equal(cash.totalEntriesCents, '3000');
  assert.equal(cash.totalExitsCents, '500');
  assert.equal(cash.entries.filter((entry) => entry.cycleUnitValue === 10 && entry.type === 'entrada').length, 2);
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: true })).status, 200);
  cash = await waitFor(async () => {
    const value = await get('/api/admin/cash');
    return value.tenExitsCents === '2000' && value.automaticTenStatus.includes('Saldo insuficiente') && value;
  });
  assert.equal(cash.totalExitsCents, '2500');
  assert.equal(cash.entries.filter((entry) => entry.cycleUnitValue === 10 && entry.type === 'saida').length, 2);
  assert.equal((await get('/api/admin/overview')).queueList[10][0].purchaseId, 'new-ten');
  await close();
  server = createServer({ usersFilePath, cashFilePath, supabaseEnabled: false });
  await start();
  cookie = await login(url(), adminEmail);
  cash = await get('/api/admin/cash');
  assert.equal(cash.tenSeparated, true);
  assert.equal(cash.tenAutomaticEnabled, true);
  assert.equal(cash.tenEntriesCents, '2000');
  assert.equal(cash.tenExitsCents, '2000');
  assert.equal(cash.totalExitsCents, '2500');
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: false })).status, 200);
  assert.equal((await post('/api/admin/cash/reset-tests', { confirm: true })).status, 200);
  cash = await get('/api/admin/cash');
  assert.equal(cash.tenSeparated, true);
  assert.equal(cash.tenEntriesCents, '0');
  assert.equal(cash.tenExitsCents, '0');
  const tenCookie = await login(url(), tenEmail);
  const purchase = await fetch(`${url()}/api/positions`, {
    method: 'POST', headers: { Cookie: tenCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 1, positionValue: 10, confirmationId: 'after-reset' })
  });
  assert.equal(purchase.status, 201);
  assert.equal((await post('/api/admin/purchases/after-reset/status', { status: 'aprovado' })).status, 200);
  cash = await get('/api/admin/cash');
  assert.equal(cash.tenEntriesCents, '1000');
  assert.equal(cash.tenExitsCents, '0');
});

test('automático separado calcula as posições de R$ 10, R$ 20 e R$ 30', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-values-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state = createInitialState();
  for (const [id, quantity] of [['one', 1], ['two', 2], ['three', 3], ['extra', 3]]) {
    const email = `${id}@example.com`;
    const state = createInitialState();
    state.positionPurchases = [{ id, unitValue: 10, quantity, status: 'pendente' }];
    users[email] = { name: id, email, passwordHash: users[userEmail].passwordHash, state };
  }
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, paymentPlans: { 10: { qrCodeSrc: 'https://example.com/qr10.png', copyPasteCode: 'pix-10' } }
  }));
  const server = createServer({ usersFilePath, cashFilePath: path.join(directory, 'cash.json'), supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const get = (route) => fetch(`${url}${route}`, { headers: { Cookie: cookie } }).then((response) => response.json());
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('A automação não atingiu o estado esperado.');
  };
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: true })).status, 200);
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: false })).status, 200);
  for (const id of ['one', 'two', 'three']) {
    assert.equal((await post(`/api/admin/purchases/${id}/status`, { status: 'aprovado' })).status, 200);
  }
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: true })).status, 200);
  let cash = await waitFor(async () => {
    const value = await get('/api/admin/cash');
    return value.tenExitsCents === '6000' && value.automaticTenStatus.includes('Saldo insuficiente') && value;
  });
  assert.deepEqual(cash.entries.filter((entry) => entry.cycleUnitValue === 10 && entry.type === 'saida')
    .map((entry) => entry.amount_cents).sort((a, b) => a - b), [1000, 1000, 1000, 1000, 1000, 1000]);
  assert.equal((await post('/api/admin/purchases/extra/status', { status: 'aprovado' })).status, 200);
  cash = await waitFor(async () => {
    const value = await get('/api/admin/cash');
    return value.tenExitsCents === '8000' && value.automaticTenStatus.includes('Saldo insuficiente') && value;
  });
  assert.equal(cash.tenEntriesCents, '9000');
  assert.equal(cash.totalEntriesCents, '9000');
  assert.equal(cash.totalExitsCents, '8000');
  assert.ok(cash.entries.some((entry) => entry.cycleUnitValue === 10 && entry.type === 'saida' && entry.amount_cents === 2000));
});

test('etapa 3 do automático de R$ 10 aceita checkout e usa a própria reserva', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-stage3-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = createInitialState();
  state.positionPurchases = [{
    id: 'source', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 1,
    balanceCredited: false, cycleApprovals: [0], cycleDepartures: [0]
  }];
  state.cycleReentries = [{
    id: 'reentry-ten', sourceType: 'purchase', sourceId: 'source', sourcePositionIndex: 0,
    unitValue: 10, quantity: 1, approvedAt: 2, cycleApproved: false
  }];
  users[userEmail].state = state;
  const fundState = createInitialState();
  fundState.positionPurchases = [{ id: 'fund', unitValue: 10, quantity: 2, status: 'pendente' }];
  users['fund@example.com'] = { name: 'Entrada', email: 'fund@example.com', passwordHash: users[userEmail].passwordHash, state: fundState };
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, paymentPlans: { 10: { qrCodeSrc: '', copyPasteCode: '', checkout_url_10: 'https://example.com/checkout-ten' } }
  }));
  const server = createServer({ usersFilePath, cashFilePath: path.join(directory, 'cash.json'), supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const get = (route) => fetch(`${url}${route}`, { headers: { Cookie: cookie } }).then((response) => response.json());
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.equal((await post('/api/admin/cash/automatic-ten', { enabled: true })).status, 200);
  assert.equal((await post('/api/admin/purchases/fund/status', { status: 'aprovado' })).status, 200);
  let cash;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    cash = await get('/api/admin/cash');
    if (cash.tenExitsCents === '2000') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(cash.tenEntriesCents, '2000');
  assert.equal(cash.tenExitsCents, '2000');
  assert.equal(cash.totalExitsCents, '2000');
  assert.equal(cash.entries.filter((entry) => entry.cycleUnitValue === 10 && entry.type === 'saida').length, 1);
  const overview = await get('/api/admin/overview');
  assert.equal(overview.users.find((user) => user.email === userEmail).manualCycleBlock.active, true);
  const saved = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(saved.users[userEmail].state.balance, 10);
});

test('automático separado de R$ 10 usa a transação específica do Supabase', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = createInitialState();
  state.positionPurchases = [{
    id: 'ten', unitValue: 10, quantity: 3, status: 'aprovado', approvedAt: 1, balanceCredited: false
  }];
  users[userEmail].state = state;
  const rows = Object.entries(users).map(([email, user]) => ({
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }));
  let enabled = true;
  let exits = 0;
  const calls = [];
  const reply = (value) => new Response(JSON.stringify(value), { status: 200 });
  const fetchImpl = async (input, options) => {
    const resource = new URL(input).pathname.split('/').pop();
    if (resource === 'amigos_usuarios' && options.method === 'GET') return reply(rows);
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(resource) && options.method === 'GET') return reply([]);
    if (resource === 'amigos_caixa_configuracao') return reply([{ automatico: false }]);
    if (resource === 'amigos_caixa' && options.method === 'GET') return reply([]);
    if (resource === 'amigos_caixa_resumo') return reply({
      totalEntriesCents: '3000', totalExitsCents: String(exits), tenSeparated: true,
      tenAutomaticEnabled: enabled, tenEntriesCents: '3000', tenExitsCents: String(exits)
    });
    if (resource === 'amigos_configurar_caixa_dez') {
      enabled = JSON.parse(options.body).p_enabled;
      return reply({ tenSeparated: true, tenAutomaticEnabled: enabled });
    }
    if (resource === 'amigos_caixa_dez_passo_v2') {
      calls.push(JSON.parse(options.body));
      const updated = structuredClone(state);
      updated.balance = 10;
      updated.positionPurchases[0].cycleApprovals = [0];
      updated.positionPurchases[0].cycleDepartures = [0];
      updated.cycleReentries = [{
        id: 'next', sourceType: 'purchase', sourceId: 'ten', sourcePositionIndex: 0,
        unitValue: 10, quantity: 3, approvedAt: 2, cycleApproved: false
      }];
      rows.find((row) => row.email === userEmail).user_data.state = updated;
      exits = 1000;
      enabled = false;
      return reply({ status: 'processed', email: userEmail, state: updated });
    }
    throw new Error(`Chamada Supabase inesperada: ${resource} ${options.method}`);
  };
  const server = createServer({
    usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret-key', fetchImpl
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  let cash;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: cookie } })).json();
    if (cash.tenExitsCents === '1000' && !cash.tenAutomaticEnabled) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(cash.tenExitsCents, '1000');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].p_manual, false);
  assert.equal(calls[0].p_id, 'ten');
  const toggle = await fetch(`${url}/api/admin/cash/automatic-ten`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(toggle.status, 200);
  assert.equal((await toggle.json()).tenAutomaticEnabled, false);
});

test('ciclo de R$ 10 paga por vaga, bloqueia pelo valor inicial e retorna uma vaga após aprovação', async (context) => {
  for (const quantity of [1, 2, 3]) {
    await context.test(`${quantity} posição(ões)`, async (scenario) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-v2-'));
      const usersFilePath = path.join(directory, 'users.json');
      const users = makeUsers();
      const mainState = createInitialState();
      mainState.positionPurchases = [{ id: 'main', unitValue: 10, quantity, status: 'pendente' }];
      users[userEmail].state = mainState;
      users[userEmail].pixKey = { type: 'email', value: userEmail };
      for (const id of ['other', 'fund']) {
        const email = `${id}@example.com`;
        const state = createInitialState();
        state.positionPurchases = [{ id, unitValue: 10, quantity: 3, status: 'pendente' }];
        users[email] = { name: id, email, passwordHash: users[userEmail].passwordHash, state };
      }
      const plans = Object.fromEntries([10, 20, 30].map((amount) =>
        [amount, { qrCodeSrc: `https://example.com/qr${amount}.png`, copyPasteCode: `pix-${amount}` }]));
      await fs.writeFile(usersFilePath, JSON.stringify({ users, paymentPlans: plans }));
      const server = createServer({ usersFilePath, cashFilePath: path.join(directory, 'cash.json'), supabaseEnabled: false, simulationEnabled: true });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      scenario.after(async () => {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await fs.rm(directory, { recursive: true, force: true });
      });
      const url = `http://127.0.0.1:${server.address().port}`;
      const adminCookie = await login(url, adminEmail);
      const userCookie = await login(url, userEmail);
      const get = async (cookie, route) => (await fetch(`${url}${route}`, { headers: { Cookie: cookie } })).json();
      const post = (cookie, route, body) => fetch(`${url}${route}`, {
        method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const adminPost = (route, body) => post(adminCookie, route, body);
      const overview = () => get(adminCookie, '/api/admin/overview');
      const approvePurchase = (id, status = 'aprovado') => adminPost(`/api/admin/purchases/${id}/status`, { status });
      const approveRepurchase = (entry) => adminPost('/api/admin/cycle-repurchases/approve', {
        email: entry.email, sourceType: entry.entryType, sourceId: entry.purchaseId,
        positionIndex: entry.purchasePositionIndex, approvedAt: entry.approvedAt
      });
      assert.equal((await adminPost('/api/admin/cash/automatic-ten', { enabled: true })).status, 200);
      assert.equal((await adminPost('/api/admin/cash/automatic-ten', { enabled: false })).status, 200);
      assert.equal((await approvePurchase('main')).status, 200);
      assert.equal((await get(userCookie, '/api/state')).balance, 0);
      let data = await overview();
      assert.equal(data.queueList[10].filter((entry) => entry.purchaseId === 'main').length, quantity);
      if (quantity < 3) assert.equal((await approveRepurchase(data.queueList[10][0])).status, 409);
      assert.equal((await approvePurchase('other')).status, 200);
      data = await overview();
      assert.equal((await approveRepurchase(data.queueList[10][1])).status, 409);
      const firstSource = data.queueList[10][0];
      let firstReentry;
      for (let index = 0; index < quantity + 3; index += 1) {
        data = await overview();
        const head = data.queueList[10][0];
        const response = await approveRepurchase(head);
        assert.equal(response.status, 200);
        const body = await response.json();
        if (index === 0) firstReentry = body.entry;
      }
      assert.equal((await approveRepurchase(firstSource)).status, 200);
      assert.equal((await get(userCookie, '/api/state')).balance, quantity * 10);
      let cash = await get(adminCookie, '/api/admin/cash');
      assert.equal(cash.tenEntriesCents, String((quantity + 3) * 1000));
      assert.equal(cash.tenExitsCents, String((quantity + 3) * 1000));
      const stage3 = { email: userEmail, entryId: firstReentry.id, approvedAt: firstReentry.approvedAt };
      assert.equal((await adminPost('/api/admin/cycle-stage3/approve', stage3)).status, 409);
      assert.equal((await approvePurchase('fund')).status, 200);
      const approved = await adminPost('/api/admin/cycle-stage3/approve', stage3);
      assert.equal(approved.status, 200);
      assert.equal((await approved.json()).balance, quantity * 10 + 10);
      assert.equal((await (await adminPost('/api/admin/cycle-stage3/approve', stage3)).json()).duplicate, true);
      const lock = {
        email: userEmail, active: true, sourceType: 'reentry', sourceId: firstReentry.id,
        positionIndex: 0, approvedAt: firstReentry.approvedAt
      };
      assert.equal((await adminPost('/api/admin/cycle-block', lock)).status, 200);
      let state = await get(userCookie, '/api/state');
      assert.equal(state.depositLock.amount, quantity * 10);
      assert.equal((await get(userCookie, `/api/payment-plans/${quantity * 10}`)).paymentPlan.copyPasteCode, `pix-${quantity * 10}`);
      assert.equal((await post(userCookie, '/api/withdrawals', { amount: '30', requestId: 'locked' })).status, 423);
      const paidResponse = await post(userCookie, '/api/positions', {
        amount: quantity, positionValue: 10, confirmationId: 'paid'
      });
      assert.equal(paidResponse.status, 201, await paidResponse.clone().text());
      assert.equal((await approvePurchase('paid', 'rejeitado')).status, 200);
      assert.equal((await get(userCookie, '/api/state')).depositLock.active, true);
      const competing = await Promise.all([approvePurchase('paid'), approvePurchase('paid')]);
      assert.deepEqual(competing.map((response) => response.status), [200, 200]);
      state = await get(userCookie, '/api/state');
      assert.equal(state.depositLock.active, false);
      assert.equal(state.balance, quantity * 10 + 10);
      data = await overview();
      assert.equal(data.queueList[10].filter((entry) => entry.purchaseId === 'paid').length, 1);
      assert.equal(data.queueList[10].at(-1).purchaseId, 'paid');
      assert.equal(data.cycleQueueList[10].find((entry) => entry.purchaseId === firstReentry.id).deleted, true);
      assert.ok(data.queueList[10].some((entry) => entry.email === 'other@example.com'));
      cash = await get(adminCookie, '/api/admin/cash');
      assert.equal(cash.tenEntriesCents, String((quantity * 2 + 6) * 1000));
      assert.equal(cash.tenExitsCents, String((quantity + 5) * 1000));
      const unlocked = await post(userCookie, '/api/withdrawals', { amount: '30', requestId: 'unlocked' });
      assert.equal(unlocked.status, quantity === 1 ? 400 : 201);
    });
  }
});

test('Ciclos mantém a compra concluída e mostra a recompra com botões independentes', async () => {
  const html = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const helperStart = html.indexOf('    function getCycleReceiverKey(email, entry, amount) {');
  const start = html.indexOf('    function renderAdminCycles(overview, selectedCycle) {');
  const end = html.indexOf('    async function loadAdminCycles()', start);
  assert.ok(helperStart !== -1 && start !== -1 && end !== -1);
  class Element {
    constructor() { this.children = []; this.attributes = {}; this.listeners = {}; this.hidden = false; this.textContent = ''; }
    get textContent() { return this._text + this.children.map((child) => typeof child === 'string' ? child : child.textContent).join(''); }
    set textContent(value) { this._text = value; this.children = []; }
    append(...children) { this.children.push(...children); }
    replaceChildren(fragment) { this.children = fragment.children; }
    closest() { return this.wrapper; }
    setAttribute(name, value) { this.attributes[name] = value; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
  }
  const body = new Element();
  body.wrapper = new Element();
  const empty = new Element();
  const clicks = [];
  const blockClicks = [];
  const deleteClicks = [];
  const document = {
    createElement: () => new Element(),
    createDocumentFragment: () => new Element(),
    querySelector: () => empty
  };
  const render = vm.runInNewContext(`(() => {
    ${html.slice(helperStart, start)}
    return (${html.slice(start, end).trim()});
  })()`, {
    document, adminCyclesBody: body, adminCyclesSaving: false,
    approveCyclePurchase: (...args) => clicks.push(args),
    toggleCycleBlock: (block) => blockClicks.push(block),
    deleteCyclePosition: (position) => deleteClicks.push(position)
  });

  const entry = (email, position, entryType, purchaseId, repurchaseApproved = false) => ({
    email, position, entryType, purchaseId, repurchaseApproved, purchasedPositions: 3,
    purchasePositionIndex: 0, cycleApproved: false, approvedAt: position,
    ...(entryType === 'reentry' ? {
      sourceType: 'purchase', sourceId: purchaseId === 'new' ? 'initial' : 'older-source',
      sourcePositionIndex: 0, stage3Approved: false
    } : {})
  });
  const original = entry('alice@example.com', 2, 'purchase', 'initial');
  const overview = {
    users: [{ name: 'Alice', email: 'alice@example.com' }, { name: 'Bruno', email: 'bruno@example.com' }],
    queueList: { 5: [entry('bruno@example.com', 1, 'reentry', 'older'),
      original, entry('bruno@example.com', 4, 'purchase', 'bruno')], 10: [] }
  };
  overview.cycleQueueList = { 5: [...overview.queueList[5]], 10: [] };
  render(overview, 5);
  const brunoIdentities = body.children[0].children[0].children;
  assert.equal(brunoIdentities[0].children[0].className, 'cycle-receiver-name');
  assert.equal(brunoIdentities[0].children[1].textContent, 'Recebendo');
  assert.notEqual(brunoIdentities[1].children[0].className, 'cycle-receiver-name');
  overview.users[1].depositLock = { active: true };
  render(overview, 5);
  assert.notEqual(body.children[0].children[0].children[0].children[0].className, 'cycle-receiver-name');
  assert.equal(body.children[1].children[0].children[0].children[0].className, 'cycle-receiver-name');
  delete overview.users[1].depositLock;
  render(overview);
  assert.match(body.children[0].children[0].textContent, /^Bruno/);
  const alice = body.children[1];
  assert.equal(alice.children[1].children.length, 1);
  assert.match(alice.children[1].children[0].children[0], /^Fila 2 .*3 posições • R\$ 15/);
  assert.equal(alice.children[2].children.length, 1);
  assert.equal(alice.children[3].children[0].children.length, 0);
  const button = alice.children[2].children[0].children[0];
  assert.equal(button.textContent, 'Aprovar');
  button.listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(clicks)), [['initial', {
    email: 'alice@example.com', sourceType: 'purchase', sourceId: 'initial', positionIndex: 0, approvedAt: 2
  }, 'repurchase']]);
  original.consolidatedQueue = true;
  original.repurchaseReady = false;
  render(overview);
  assert.equal(body.children[1].children[2].children[0].children[0].disabled, true);
  original.repurchaseReady = true;
  render(overview);
  assert.equal(body.children[1].children[2].children[0].children[0].disabled, false);
  delete original.consolidatedQueue;
  delete original.repurchaseReady;
  original.repurchaseApproved = true;
  original.position = null;
  original.cycleApproved = true;
  const reentry = entry('alice@example.com', 4, 'reentry', 'new');
  reentry.purchasedPositions = 1;
  overview.cycleQueueList[5].push(reentry);
  overview.queueList[5].push(reentry);
  render(overview);
  const updated = body.children[1];
  assert.equal(updated.children[1].children.length, 2);
  assert.match(updated.children[1].children[0].children[0], /^Fila concluída/);
  assert.equal(updated.children[1].children[0].children[1].textContent, 'Aprovado');
  assert.equal(updated.children[1].children[0].children[1].disabled, true);
  assert.match(updated.children[1].children[1].children[0], /^Fila 4 /);
  assert.equal(updated.children[1].children[1].children[1].textContent, 'Aprovado');
  assert.equal(updated.children[1].children[1].children[1].disabled, true);
  assert.equal(updated.children[2].children.length, 2);
  assert.equal(updated.children[2].children[0].children[0].textContent, 'Aprovado');
  assert.equal(updated.children[2].children[0].children[0].disabled, true);
  const stage3 = updated.children[3].children[0];
  assert.match(stage3.children[0], /^Fila 4 \(R\$ 15\) — 3 posições • R\$ 30/);
  assert.equal(stage3.children[1].textContent, 'Aprovar');
  stage3.children[1].listeners.click();
  const nextButton = updated.children[2].children[1].children[0];
  assert.equal(nextButton.textContent, 'Aprovar');
  assert.equal(nextButton.disabled, false);
  nextButton.listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(clicks[1])), ['new', {
    email: 'alice@example.com', entryId: 'new', approvedAt: 4
  }, 'stage3']);
  assert.deepEqual(JSON.parse(JSON.stringify(clicks[2])), ['new', {
    email: 'alice@example.com', sourceType: 'reentry', sourceId: 'new', positionIndex: 0, approvedAt: 4
  }, 'repurchase']);
  reentry.position = null;
  reentry.stage3Approved = true;
  render(overview);
  const completedStage3 = body.children[1].children[3].children[0];
  assert.match(completedStage3.children[0], /^Fila concluída/);
  assert.equal(completedStage3.children[1].textContent, 'Aprovado');
  assert.equal(completedStage3.children[1].disabled, true);
  const createPair = (id, quantity, position) => {
    const source = { ...entry('alice@example.com', position, 'purchase', id, true), purchasedPositions: quantity };
    const child = { ...entry('alice@example.com', position + 1, 'reentry', `${id}-child`),
      sourceId: id, purchasedPositions: quantity };
    return [source, child];
  };
  overview.users = [{ name: 'Alice', email: 'alice@example.com' }];
  overview.cycleQueueList = { 5: [...createPair('one-five', 1, 1), ...createPair('two-five', 2, 3)],
    10: createPair('one-ten', 1, 1) };
  overview.queueList = overview.cycleQueueList;
  render(overview);
  const amounts = body.children[0].children[3].children;
  assert.match(amounts[0].children[0], /^Fila 2 \(R\$ 5\) — 1 posição • R\$ 10/);
  assert.match(amounts[2].children[0], /^Fila 4 \(R\$ 10\) — 2 posições • R\$ 20/);
  assert.match(amounts[4].children[0], /^Fila 2 \(R\$ 10\) — 1 posição • R\$ 20/);
  const firstBlockButton = body.children[0].children[5].children[0].children[0];
  assert.equal(firstBlockButton.textContent, 'Bloquear');
  firstBlockButton.listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(blockClicks[0])), {
    email: 'alice@example.com', active: true, sourceType: 'purchase',
    sourceId: 'one-five', positionIndex: 0, approvedAt: 1
  });
  const firstDeleteButton = body.children[0].children[6].children[0].children[0];
  assert.equal(firstDeleteButton.textContent, 'Excluir');
  firstDeleteButton.listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(deleteClicks[0])), {
    email: 'alice@example.com', sourceType: 'purchase', sourceId: 'one-five',
    positionIndex: 0, approvedAt: 1
  });
  overview.users[0].manualCycleBlock = {
    active: true, id: 'block-1', sourceType: 'purchase', sourceId: 'one-five',
    positionIndex: 0, approvedAt: 1
  };
  render(overview);
  const blockButtons = body.children[0].children[5].children.map((item) => item.children[0]);
  assert.equal(blockButtons[0].textContent, 'Desbloquear');
  assert.equal(blockButtons[1].disabled, true);
  blockButtons[0].listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(blockClicks[1])), {
    email: 'alice@example.com', active: false, blockId: 'block-1'
  });
  overview.cycleQueueList[5][0].deleted = true;
  render(overview);
  const remainingBlocks = body.children[0].children[5].children;
  assert.equal(remainingBlocks.at(-1).children[0].textContent, 'Desbloquear');
  assert.equal(body.children[0].children[6].children.length, 5);
  overview.cycleQueueList = { 5: [], 10: [] };
  render(overview);
  assert.equal(body.children[0].children[5].children[0].children[0].textContent, 'Desbloquear');
  overview.users[0].hasDeletedCycles = true;
  delete overview.users[0].manualCycleBlock;
  const [retainedSource, deletedChild] = createPair('retained', 1, 1);
  deletedChild.deleted = true;
  deletedChild.position = null;
  deletedChild.stage3Approved = true;
  overview.cycleQueueList = { 5: [retainedSource, deletedChild], 10: [] };
  render(overview);
  assert.equal(body.children[0].children[1].children.length, 1);
  assert.equal(body.children[0].children[3].children[0].children.length, 0);
  overview.cycleQueueList = { 5: [], 10: [] };
  render(overview);
  assert.equal(body.children.length, 0);
});

test('as duas páginas removem bloqueados da fila ativa de R$ 5 sem alterar R$ 10', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const start = html.indexOf('    function getActiveQueueEntries(entries, amount) {');
    const end = html.indexOf('    function renderQueueSummary', start);
    assert.ok(start !== -1 && end !== -1);
    const getActiveQueueEntries = vm.runInNewContext(`(${html.slice(start, end).trim()})`);
    const entries = [
      { position: 1, name: 'Bloqueada', blocked: true },
      { position: 2, name: 'Elegível', blocked: false }
    ];
    assert.deepEqual(JSON.parse(JSON.stringify(getActiveQueueEntries(entries, 5))), [
      { position: 1, name: 'Elegível', blocked: false }
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(getActiveQueueEntries(entries, 10))), entries);
  }
});

test('fallback do recebedor do painel ignora bloqueados na fila de R$ 5 nas duas páginas', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const start = html.indexOf('    function getCycleReceiverKey(email, entry, amount) {');
    const end = html.indexOf('    function renderAdminCycles', start);
    assert.ok(start !== -1 && end !== -1);
    const helpers = vm.runInNewContext(`(() => {
      ${html.slice(start, end)}
      return { getCycleReceiverKey, getCurrentCycleReceiverKey };
    })()`);
    const blockedEntry = {
      position: 1, email: 'blocked@example.com', entryType: 'purchase',
      purchaseId: 'blocked', purchasePositionIndex: 0, approvedAt: 1
    };
    const eligibleEntry = {
      position: 2, email: 'eligible@example.com', entryType: 'purchase',
      purchaseId: 'eligible', purchasePositionIndex: 0, approvedAt: 2
    };
    const overview = {
      users: [
        { email: blockedEntry.email, depositLock: { active: true } },
        { email: eligibleEntry.email, depositLock: { active: false } }
      ],
      queueList: { 5: [blockedEntry, eligibleEntry], 10: [blockedEntry] }
    };
    assert.equal(
      helpers.getCurrentCycleReceiverKey(overview, 5),
      helpers.getCycleReceiverKey(eligibleEntry.email, eligibleEntry, 5)
    );
    assert.equal(
      helpers.getCurrentCycleReceiverKey(overview, 10),
      helpers.getCycleReceiverKey(blockedEntry.email, blockedEntry, 10)
    );
  }
});

test('botão de reset solicita confirmação antes de chamar a rota', async () => {
  const html = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const start = html.indexOf("    cashResetTests.addEventListener('click'");
  const end = html.indexOf('    async function loadCashHistory()', start);
  assert.ok(start !== -1 && end !== -1);
  let click;
  let confirmation;
  let allow = false;
  let cashLoaded = true;
  const calls = [];
  const message = { textContent: '', dataset: {} };
  const resetButton = { disabled: false, addEventListener: (event, listener) => { click = listener; } };
  const context = {
    cashResetTests: resetButton, cashAutomatic: { disabled: false }, purchaseCashSaving: false,
    purchaseCashMessage: message, adminCycles: { hidden: true },
    confirm: (text) => { confirmation = text; return allow; },
    request: async (...args) => { calls.push(args); },
    loadPurchaseCash: async () => cashLoaded,
    loadAdminOverview: async () => {},
    loadAdminCycles: async () => {}
  };
  vm.runInNewContext(html.slice(start, end), context);
  await click();
  assert.equal(confirmation, 'Tem certeza que deseja zerar o Caixa, os saldos dos usuários, as filas e os ciclos de teste? As configurações, chaves Pix e cadastros dos usuários serão mantidos.');
  assert.equal(calls.length, 0);
  allow = true;
  await click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/admin/cash/reset-tests');
  assert.deepEqual(JSON.parse(calls[0][1].body), { confirm: true });
  assert.equal(message.textContent, 'Dados de teste zerados.');
  cashLoaded = false;
  await click();
  assert.match(message.textContent, /Dados zerados, mas houve falha/);
});

test('exclusão remove somente a posição, preserva vínculos e renumera a fila após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-delete-cycle-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 1, balanceCredited: false }
  ];
  users[userEmail].state.cycleReentries = [
    { id: 'child', sourceType: 'purchase', sourceId: 'five', sourcePositionIndex: 0,
      unitValue: 5, quantity: 3, approvedAt: 2, cycleApproved: false }
  ];
  const otherState = createInitialState();
  otherState.positionPurchases = [{ id: 'other', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 3 }];
  users['outro@example.com'] = { name: 'Outro', email: 'outro@example.com', passwordHash: users[userEmail].passwordHash, state: otherState };
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let server = createServer({ usersFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  let userCookie = await login(url(), userEmail);
  const post = (cookie, route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const overview = () => fetch(`${url()}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((response) => response.json());
  const route = '/api/admin/cycle-positions/delete';
  const position = (index) => ({ email: userEmail, sourceType: 'purchase', sourceId: 'five', positionIndex: index, approvedAt: 1 });
  const child = { email: userEmail, sourceType: 'reentry', sourceId: 'child', positionIndex: 0, approvedAt: 2 };
  assert.equal((await post(userCookie, route, position(1))).status, 403);
  const abort = new AbortController();
  const events = await fetch(`${url()}/api/queues/events`, { headers: { Cookie: userCookie }, signal: abort.signal });
  const reader = events.body.getReader();
  await reader.read();
  const result = await post(adminCookie, route, position(1));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).duplicate, false);
  assert.match(new TextDecoder().decode((await reader.read()).value), /fila-atualizada/);
  abort.abort();
  let current = await overview();
  assert.deepEqual(current.queueList[5].map((item) => [item.position, item.purchaseId, item.purchasePositionIndex]), [
    [1, 'five', 0], [2, 'five', 2], [3, 'child', 0], [4, 'other', 0]
  ]);
  assert.equal(current.cycleQueueList[5].find((item) => item.purchaseId === 'five' && item.purchasePositionIndex === 1).deleted, true);
  assert.equal((await (await post(adminCookie, route, position(1))).json()).duplicate, true);
  assert.equal((await post(adminCookie, '/api/admin/cycle-positions/approve', {
    email: userEmail, purchaseId: 'five', positionIndex: 1, approvedAt: 1
  })).status, 409);
  assert.equal((await post(adminCookie, '/api/admin/cycle-repurchases/approve', position(1))).status, 409);
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  userCookie = await login(url(), userEmail);
  current = await overview();
  assert.deepEqual(current.queueList[5].map((item) => item.position), [1, 2, 3, 4]);
  assert.equal(current.users.find((item) => item.email === userEmail).hasDeletedCycles, true);
  assert.equal((await post(adminCookie, '/api/admin/cycle-stage3/approve', {
    email: userEmail, entryId: 'child', approvedAt: 2
  })).status, 200);
  assert.equal((await post(adminCookie, route, position(0))).status, 200);
  assert.equal((await post(adminCookie, route, child)).status, 200);
  assert.equal((await post(adminCookie, '/api/admin/cycle-stage3/approve', {
    email: userEmail, entryId: 'child', approvedAt: 2
  })).status, 409);
  assert.equal((await post(adminCookie, route, position(2))).status, 200);
  current = await overview();
  assert.deepEqual(current.queueList[5].map((item) => [item.position, item.email]), [
    [1, 'outro@example.com'], [2, 'ciclos@example.com']
  ]);
  assert.equal(current.users.find((item) => item.email === userEmail).purchases[0].quantity, 3);
  const state = await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 27.5);
  assert.equal(state.cycleDeletions.length, 4);
});

test('exclusão da última posição mantém o bloqueio até o ADM liberar a conta', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-delete-blocked-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'only', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 1 }
  ];
  users[userEmail].state.manualCycleBlock = { active: true, id: 'block-1', sourceType: 'purchase',
    sourceId: 'only', positionIndex: 0, approvedAt: 1, unitValue: 5, quantity: 2, amount: 10 };
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const first = { email: userEmail, sourceType: 'purchase', sourceId: 'only', positionIndex: 0, approvedAt: 1 };
  const position = { ...first, positionIndex: 1 };
  assert.equal((await post('/api/admin/cycle-positions/delete', first)).status, 200);
  assert.equal((await post('/api/admin/cycle-positions/delete', position)).status, 200);
  const overview = await (await fetch(`${url}/api/admin/overview`, { headers: { Cookie: cookie } })).json();
  assert.equal(overview.users.find((item) => item.email === userEmail).manualCycleBlock.active, true);
  assert.equal((await post('/api/admin/cycle-block', { email: userEmail, active: false, blockId: 'block-1' })).status, 200);
  assert.equal((await post('/api/admin/cycle-positions/delete', position)).status, 200);
  const userCookie = await login(url, userEmail);
  assert.equal((await fetch(`${url}/api/queues`, { headers: { Cookie: userCookie } })).status, 200);
});

test('exclusão recupera resposta perdida do Supabase sem repetir ou recriar posição', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-delete-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[adminEmail].referralCode = 'ADMIN';
  users[userEmail].referralCode = 'USER';
  users[userEmail].state.positionPurchases = [
    { id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 1 }
  ];
  const rows = new Map(Object.entries(users).map(([email, user]) => [email, {
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }]));
  let functionMissing = true;
  let loseResponse = true;
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_usuarios' && options.method === 'GET') return new Response(JSON.stringify([...rows.values()]));
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') return new Response('[]');
    if (table === 'amigos_excluir_posicao_ciclo') {
      if (functionMissing) return new Response(JSON.stringify({ code: 'PGRST202' }), { status: 404 });
      const body = JSON.parse(options.body);
      const state = rows.get(body.p_email).user_data.state;
      const deletion = { sourceType: body.p_source_type, sourceId: body.p_source_id,
        positionIndex: body.p_position_index, approvedAt: body.p_approved_at };
      state.cycleDeletions = state.cycleDeletions || [];
      const duplicate = state.cycleDeletions.some((item) => JSON.stringify(item) === JSON.stringify(deletion));
      if (!duplicate) state.cycleDeletions.push(deletion);
      if (loseResponse) {
        loseResponse = false;
        throw new Error('Resposta da exclusão perdida');
      }
      return new Response(JSON.stringify({ deletions: state.cycleDeletions, duplicate }));
    }
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({ usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const body = { email: userEmail, sourceType: 'purchase', sourceId: 'five', positionIndex: 1, approvedAt: 1 };
  const remove = () => fetch(`${url}/api/admin/cycle-positions/delete`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.equal((await remove()).status, 503);
  assert.equal(rows.get(userEmail).user_data.state.cycleDeletions, undefined);
  functionMissing = false;
  assert.equal((await remove()).status, 503);
  assert.equal(rows.get(userEmail).user_data.state.cycleDeletions.length, 1);
  const retry = await remove();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).duplicate, true);
  const overview = await (await fetch(`${url}/api/admin/overview`, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(overview.queueList[5].map((item) => item.purchasePositionIndex), [0, 2]);
});

test('bloqueio manual usa Pix, permite desbloqueio por compra e mantém o botão manual', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-manual-block-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'six', unitValue: 5, quantity: 6, status: 'aprovado', approvedAt: 1, balanceCredited: false },
    { id: 'two', unitValue: 10, quantity: 2, status: 'aprovado', approvedAt: 2, balanceCredited: false }
  ];
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let server = createServer({ usersFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  let userCookie = await login(url(), userEmail);
  const get = (cookie, route) => fetch(`${url()}${route}`, { headers: { Cookie: cookie } });
  const post = (cookie, route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const lock = { email: userEmail, active: true, sourceType: 'purchase', sourceId: 'six', positionIndex: 2, approvedAt: 1 };
  assert.equal((await post(userCookie, '/api/admin/cycle-block', lock)).status, 403);
  assert.equal((await post(adminCookie, '/api/admin/cycle-block', lock)).status, 409);
  let overview = await (await get(adminCookie, '/api/admin/overview')).json();
  assert.equal(overview.extraPaymentPlans.find((plan) => plan.unitValue === 30).qrCodeConfigured, false);
  const plans = Object.fromEntries([...overview.paymentPlans, ...overview.extraPaymentPlans].map((plan) =>
    [plan.unitValue, { qrCodeSrc: '', copyPasteCode: '' }]));
  plans[30] = { qrCodeSrc: 'https://example.com/qr30.png', copyPasteCode: 'pix-30' };
  assert.equal((await post(adminCookie, '/api/admin/payment-plans', { paymentPlans: plans })).status, 200);
  const abort = new AbortController();
  const events = await fetch(`${url()}/api/account/events`, { headers: { Cookie: userCookie }, signal: abort.signal });
  const reader = events.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /conectado/);
  const responses = await Promise.all([
    post(adminCookie, '/api/admin/cycle-block', lock),
    post(adminCookie, '/api/admin/cycle-block', { ...lock, sourceId: 'two', positionIndex: 0, approvedAt: 2 })
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const block = (await responses[0].json()).block;
  assert.equal(block.amount, 30);
  assert.equal(block.quantity, 6);
  assert.match(new TextDecoder().decode((await reader.read()).value), /bloqueio-atualizado/);
  abort.abort();
  assert.equal((await get(userCookie, '/api/queues')).status, 423);
  assert.equal((await get(userCookie, '/api/payment-plans/5')).status, 423);
  assert.equal((await (await get(userCookie, '/api/payment-plans/30')).json()).paymentPlan.copyPasteCode, 'pix-30');
  assert.equal((await post(userCookie, '/api/positions', { amount: 1, positionValue: 5 })).status, 409);
  assert.equal((await post(adminCookie, '/api/admin/payment-plans', {
    paymentPlans: { ...plans, 30: { qrCodeSrc: '', copyPasteCode: '' } }
  })).status, 409);
  let state = await (await get(userCookie, '/api/state')).json();
  assert.equal(state.depositLock.kind, 'manual');
  assert.equal(state.depositLock.amount, 30);
  const submitted = await post(userCookie, '/api/positions', { amount: 6, positionValue: 5, confirmationId: 'manual-1' });
  assert.equal(submitted.status, 201);
  const purchase = (await submitted.json()).positionPurchases.find((entry) => entry.confirmationId === 'manual-1');
  assert.equal(purchase.quantity, 6);
  assert.equal((await post(adminCookie, `/api/admin/purchases/${purchase.id}/status`, { status: 'aprovado' })).status, 200);
  state = await (await get(userCookie, '/api/state')).json();
  assert.equal(state.depositLock.active, false);
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  userCookie = await login(url(), userEmail);
  state = await (await get(userCookie, '/api/state')).json();
  assert.equal(state.manualCycleBlock.id, block.id);
  assert.equal(state.manualCycleBlock.active, false);
  overview = await (await get(adminCookie, '/api/admin/overview')).json();
  const queueLength = overview.queueList[5].length;
  const again = (await (await post(adminCookie, '/api/admin/cycle-block', lock)).json()).block;
  assert.equal((await post(adminCookie, '/api/admin/cycle-block', { email: userEmail, active: false, blockId: 'wrong' })).status, 409);
  assert.equal((await post(adminCookie, '/api/admin/cycle-block', { email: userEmail, active: false, blockId: again.id })).status, 200);
  assert.equal((await get(userCookie, '/api/queues')).status, 200);
  overview = await (await get(adminCookie, '/api/admin/overview')).json();
  assert.equal(overview.queueList[5].length, queueLength);
});

test('bloqueio manual aceita checkout e preserva a exigência de depósito', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-checkout-block-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'initial', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 1 }
  ];
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const admin = await login(url, adminEmail);
  const user = await login(url, userEmail);
  const get = (cookie, route) => fetch(`${url}${route}`, { headers: { Cookie: cookie } });
  const post = (cookie, route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const checkoutPlans = {
    '5-1': '', '5-2': 'https://example.com/cinco-dois', '5-3': '',
    '10-1': 'https://example.com/dez-um', '10-2': '', '10-3': ''
  };
  assert.equal((await post(admin, '/api/admin/payment-plans', { checkoutPlans })).status, 200);
  const lock = await post(admin, '/api/admin/cycle-block', {
    email: userEmail, active: true, sourceType: 'purchase', sourceId: 'initial', positionIndex: 0, approvedAt: 1
  });
  assert.equal(lock.status, 200);
  assert.equal((await post(admin, '/api/admin/payment-plans', {
    checkoutPlans: { ...checkoutPlans, '5-2': '' }
  })).status, 409);
  assert.equal((await get(user, '/api/queues')).status, 423);
  const plan = await (await get(user, '/api/payment-plans/10?unitValue=5')).json();
  assert.equal(plan.paymentPlan.checkout_url, checkoutPlans['5-2']);
  const purchase = await post(user, '/api/positions', {
    amount: 2, positionValue: 5, confirmationId: 'manual-checkout', requireCheckout: true
  });
  assert.equal(purchase.status, 201);
  assert.equal((await purchase.json()).checkout_url, checkoutPlans['5-2']);
  assert.equal((await get(user, '/api/queues')).status, 423);
  assert.equal((await post(admin, '/api/admin/purchases/manual-checkout/status', { status: 'aprovado' })).status, 200);
  assert.equal((await get(user, '/api/queues')).status, 200);
});

test('desbloqueio manual preserva bloqueio automático anterior', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-independent-locks-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.needsNextCycle = true;
  users[userEmail].state.positionPurchases = [
    { id: 'initial', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 1 }
  ];
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, paymentPlans: { 10: { qrCodeSrc: 'https://example.com/qr10.png', copyPasteCode: 'pix-10' } }
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = await login(url, adminEmail);
  const userCookie = await login(url, userEmail);
  const post = (body) => fetch(`${url}/api/admin/cycle-block`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const lock = await post({ email: userEmail, active: true, sourceType: 'purchase',
    sourceId: 'initial', positionIndex: 0, approvedAt: 1 });
  assert.equal(lock.status, 200);
  const block = (await lock.json()).block;
  assert.equal((await post({ email: userEmail, active: false, blockId: block.id })).status, 200);
  const response = await fetch(`${url}/api/queues`, { headers: { Cookie: userCookie } });
  assert.equal(response.status, 423);
  const state = await (await fetch(`${url}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.needsNextCycle, true);
  assert.equal(state.depositLock.active, true);
  assert.equal(state.depositLock.kind, undefined);
  assert.equal(state.depositLock.amount, 10);
});

test('bloqueio Supabase recupera respostas perdidas sem sobrescrever outro bloqueio', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-block-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'initial', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 1 }
  ];
  const rows = new Map(Object.entries(users).map(([email, user]) => [email, {
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }]));
  let functionMissing = true;
  let loseLockResponse = true;
  let loseUnlockResponse = true;
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_usuarios' && options.method === 'GET') return new Response(JSON.stringify([...rows.values()]));
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') {
      return new Response(JSON.stringify([{ setting_value: {
        15: { qrCodeSrc: 'https://example.com/qr15.png', copyPasteCode: 'pix-15' }
      } }]));
    }
    if (table === 'amigos_atualizar_bloqueio_ciclo') {
      if (functionMissing) return new Response(JSON.stringify({ code: 'PGRST202' }), { status: 404 });
      const { p_email: email, p_block: requested } = JSON.parse(options.body);
      const state = rows.get(email).user_data.state;
      if (requested.active) {
        if (!state.manualCycleBlock || !state.manualCycleBlock.active) state.manualCycleBlock = requested;
        if (loseLockResponse) {
          loseLockResponse = false;
          throw new Error('Resposta do bloqueio perdida');
        }
      } else {
        assert.equal(requested.id, state.manualCycleBlock.id);
        state.manualCycleBlock.active = false;
        if (loseUnlockResponse) {
          loseUnlockResponse = false;
          throw new Error('Resposta do desbloqueio perdida');
        }
      }
      return new Response(JSON.stringify({ block: state.manualCycleBlock }));
    }
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({ usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = await login(url, adminEmail);
  const post = (body) => fetch(`${url}/api/admin/cycle-block`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const request = { email: userEmail, active: true, sourceType: 'purchase', sourceId: 'initial', positionIndex: 1, approvedAt: 1 };
  assert.equal((await post(request)).status, 503);
  assert.equal(rows.get(userEmail).user_data.state.manualCycleBlock, undefined);
  functionMissing = false;
  assert.equal((await post(request)).status, 503);
  const persisted = rows.get(userEmail).user_data.state.manualCycleBlock;
  assert.equal(persisted.active, true);
  const retry = await post(request);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).block.id, persisted.id);
  const unlock = { email: userEmail, active: false, blockId: persisted.id };
  assert.equal((await post(unlock)).status, 503);
  assert.equal((await post(unlock)).status, 200);
  assert.equal(rows.get(userEmail).user_data.state.manualCycleBlock.active, false);
});

test('preserva posições individuais de compras legadas após reinício', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-cycle-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  for (const purchase of users[userEmail].state.positionPurchases) {
    if (purchase.status === 'pendente' && purchase.unitValue === 5) {
      purchase.status = 'rejeitado';
      purchase.everApproved = true;
    }
  }
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let server = createServer({ usersFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  let userCookie = await login(url(), userEmail);
  const post = (cookie, route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const approvePurchase = (id) => post(adminCookie, `/api/admin/purchases/${id}/status`, { status: 'aprovado' });
  assert.equal((await approvePurchase('five')).status, 200);
  assert.equal((await approvePurchase('two')).status, 200);
  assert.equal((await approvePurchase('single')).status, 200);
  assert.equal((await approvePurchase('ten')).status, 200);
  let state = await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 12.5);
  const overview = await (await fetch(`${url()}/api/admin/overview`, { headers: { Cookie: adminCookie } })).json();
  assert.deepEqual(overview.queueList[5].map((entry) => [entry.position, entry.purchaseId, entry.purchasePositionIndex, entry.cycleApproved]), [
    [1, 'legacy', 0, true], [2, 'five', 0, false], [3, 'five', 1, false], [4, 'five', 2, false],
    [5, 'two', 0, false], [6, 'two', 1, false], [7, 'single', 0, false]
  ]);
  assert.equal(overview.queueList[10][0].cycleApproved, false);
  const position = (entry) => ({
    email: userEmail, purchaseId: entry.purchaseId, positionIndex: entry.purchasePositionIndex, approvedAt: entry.approvedAt
  });
  const five = position(overview.queueList[5][1]);
  const ten = position(overview.queueList[10][0]);
  const route = '/api/admin/cycle-positions/approve';
  assert.equal((await post(userCookie, route, five)).status, 403);
  assert.equal((await post(adminCookie, route, { ...five, positionIndex: 3 })).status, 400);
  assert.equal((await post(adminCookie, route, { ...five, approvedAt: 0 })).status, 409);
  const responses = await Promise.all([post(adminCookie, route, five), post(adminCookie, route, five)]);
  const firstResults = await Promise.all(responses.map((response) => response.json()));
  assert.deepEqual(firstResults.map((result) => result.duplicate).sort(), [false, true]);
  assert.equal(firstResults[0].balance, 27.5);
  assert.equal(firstResults[1].balance, 27.5);
  assert.equal((await (await post(adminCookie, route, position(overview.queueList[5][2]))).json()).balance, 42.5);
  assert.equal((await (await post(adminCookie, route, position(overview.queueList[5][3]))).json()).balance, 57.5);
  assert.equal((await (await post(adminCookie, route, position(overview.queueList[5][4]))).json()).balance, 67.5);
  assert.equal((await post(adminCookie, route, ten)).status, 409);
  assert.equal((await (await post(adminCookie, route, position(overview.queueList[5][6]))).json()).balance, 72.5);
  assert.equal((await (await post(adminCookie, route, position(overview.queueList[5][0]))).json()).balance, 72.5);
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  userCookie = await login(url(), userEmail);
  assert.equal((await (await post(adminCookie, route, five)).json()).duplicate, true);
  state = await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 72.5);
  const cash = await (await fetch(`${url()}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(cash.totalEntriesCents, '5000');
  assert.equal(cash.totalExitsCents, '6000');
  assert.equal(cash.entries.filter((item) => item.type === 'saida' && item.description.startsWith('Etapa 1')).length, 5);
  const after = await (await fetch(`${url()}/api/admin/overview`, { headers: { Cookie: adminCookie } })).json();
  assert.deepEqual(after.queueList[5].map((entry) => [entry.purchaseId, entry.purchasePositionIndex, entry.position]), [
    ['legacy', 0, 1], ['two', 1, 2]
  ]);
  assert.equal(after.cycleQueueList[5].length, 7);
});

test('aprovação mantém linha no ADM, retira da fila pública e permite recompra após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-queue-departure-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 1, balanceCredited: false }
  ];
  const otherState = createInitialState();
  otherState.positionPurchases = [
    { id: 'old', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 2, balanceCredited: false, cycleApprovals: [0] }
  ];
  users['outro@example.com'] = { name: 'Outro', email: 'outro@example.com', passwordHash: users[userEmail].passwordHash, state: otherState };
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let server = createServer({ usersFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  let userCookie = await login(url(), userEmail);
  const post = (route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const overview = () => fetch(`${url()}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((response) => response.json());
  const queues = () => fetch(`${url()}/api/queues`, { headers: { Cookie: userCookie } }).then((response) => response.json());
  const approval = { email: userEmail, purchaseId: 'five', positionIndex: 0, approvedAt: 1 };
  assert.equal((await (await post('/api/admin/cycle-positions/approve', approval)).json()).balance, 27.5);
  let current = await overview();
  assert.deepEqual(current.queueList[5].map((item) => [item.position, item.purchaseId, item.purchasePositionIndex]), [
    [1, 'five', 1], [2, 'five', 2], [3, 'old', 0]
  ]);
  assert.deepEqual((await queues())[5].map((item) => [item.position, item.name]), [[1, 'Pessoa'], [2, 'Pessoa'], [3, 'Outro']]);
  assert.equal(current.queueList[5][2].cycleApproved, true);
  assert.equal(current.cycleQueueList[5][0].position, null);
  assert.equal(current.cycleQueueList[5][0].cycleApproved, true);
  assert.equal(current.cycleQueueList[5][0].repurchaseApproved, false);
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  userCookie = await login(url(), userEmail);
  assert.equal((await (await post('/api/admin/cycle-positions/approve', approval)).json()).duplicate, true);
  const repurchase = { email: userEmail, sourceType: 'purchase', sourceId: 'five', positionIndex: 0, approvedAt: 1 };
  assert.equal((await post('/api/admin/cycle-repurchases/approve', repurchase)).status, 200);
  current = await overview();
  assert.equal(current.cycleQueueList[5][0].repurchaseApproved, true);
  assert.equal(current.cycleQueueList[5].at(-1).entryType, 'reentry');
  assert.equal(current.cycleQueueList[5].at(-1).position, 4);
  assert.equal(current.cycleQueueList[5].at(-1).repurchaseApproved, false);
  assert.equal(current.cycleQueueList[5].at(-1).purchasedPositions, 3);
  const publicQueue = (await queues())[5];
  assert.equal(publicQueue.at(-1).position, 4);
  assert.equal(publicQueue.at(-1).purchasedPositions, 3);
  assert.equal((await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json()).balance, 27.5);
});

test('etapa 3 credita o dobro, remove só a vaga vinculada e mantém o histórico após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-stage3-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 1, balanceCredited: false },
    { id: 'two', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 2, balanceCredited: false },
    { id: 'ten', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 3, balanceCredited: false }
  ];
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let server = createServer({ usersFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  let eventsController;
  await start();
  context.after(async () => {
    if (eventsController) eventsController.abort();
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  let userCookie = await login(url(), userEmail);
  const post = (cookie, route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const overview = () => fetch(`${url()}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((response) => response.json());
  const queues = () => fetch(`${url()}/api/queues`, { headers: { Cookie: userCookie } }).then((response) => response.json());
  const newEntries = [];
  for (const [sourceId, approvedAt] of [['five', 1], ['two', 2]]) {
    const response = await post(adminCookie, '/api/admin/cycle-repurchases/approve', {
      email: userEmail, sourceType: 'purchase', sourceId, positionIndex: 0, approvedAt
    });
    assert.equal(response.status, 200);
    newEntries.push((await response.json()).entry);
  }
  let current = await overview();
  assert.deepEqual(current.queueList[5].slice(-2).map((item) => item.purchaseId), [newEntries[0].id, newEntries[1].id]);
  assert.equal(current.cycleQueueList[5].find((item) => item.purchaseId === newEntries[0].id).sourceId, 'five');
  const approve = (entry) => ({ email: userEmail, entryId: entry.id, approvedAt: entry.approvedAt });
  const route = '/api/admin/cycle-stage3/approve';
  assert.equal((await post(userCookie, route, approve(newEntries[0]))).status, 403);
  assert.equal((await post(adminCookie, route, { ...approve(newEntries[0]), approvedAt: 1 })).status, 409);
  assert.equal((await fetch(`${url()}/api/queues/events`)).status, 401);
  eventsController = new AbortController();
  const stream = await fetch(`${url()}/api/queues/events`, { headers: { Cookie: userCookie }, signal: eventsController.signal });
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /conectado/);
  const replies = await Promise.all([post(adminCookie, route, approve(newEntries[0])), post(adminCookie, route, approve(newEntries[0]))]);
  const results = await Promise.all(replies.map((response) => response.json()));
  assert.match(new TextDecoder().decode((await reader.read()).value), /fila-atualizada/);
  assert.deepEqual(results.map((result) => result.duplicate).sort(), [false, true]);
  assert.equal(results[0].balance, 27.5);
  current = await overview();
  assert.equal(current.queueList[5].some((item) => item.purchaseId === newEntries[0].id), false);
  assert.equal(current.queueList[5].find((item) => item.purchaseId === newEntries[1].id).position, 6);
  assert.equal(current.queueList[5].at(-1).entryType, 'reentry');
  assert.equal(current.queueList[5].at(-1).position, 7);
  assert.equal((await queues())[5].at(-1).entryType, 'reentry');
  assert.equal((await queues())[5].at(-1).position, 7);
  const history = current.cycleQueueList[5].find((item) => item.purchaseId === newEntries[0].id);
  assert.equal(history.position, null);
  assert.equal(history.stage3Approved, true);
  assert.equal(current.cycleQueueList[5].find((item) => item.purchaseId === 'five' && item.purchasePositionIndex === 0).repurchaseApproved, true);
  assert.equal((await (await post(adminCookie, route, approve(newEntries[1]))).json()).balance, 37.5);
  current = await overview();
  const nextCycle = { entry: current.queueList[5].find((item) => item.entryType === 'reentry' && item.sourceId === newEntries[0].id) };
  assert.equal(nextCycle.entry.purchasedPositions, 3);
  nextCycle.entry = { id: nextCycle.entry.purchaseId, approvedAt: nextCycle.entry.approvedAt };
  assert.equal((await (await post(adminCookie, route, approve(nextCycle.entry))).json()).balance, 52.5);
  eventsController.abort();
  eventsController = null;
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  userCookie = await login(url(), userEmail);
  assert.equal((await (await post(adminCookie, route, approve(newEntries[0]))).json()).duplicate, true);
  assert.equal((await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json()).balance, 52.5);
  const cash = await (await fetch(`${url()}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(cash.totalExitsCents, '8000');
  assert.equal(cash.entries.filter((item) => item.type === 'saida' && item.description.startsWith('Etapa 3')).length, 3);
  current = await overview();
  assert.equal(current.cycleQueueList[5].find((item) => item.purchaseId === newEntries[0].id).stage3Approved, true);
  assert.equal(current.queueList[5].length, 7);
  assert.equal(current.queueList[10].length, 1);
});

test('recupera aprovação salva no Supabase após perda de resposta sem duplicar crédito', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-cycle-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases[0] = {
    id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 123, balanceCredited: false
  };
  const rows = new Map(Object.entries(users).map(([email, user]) => [email, {
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }]));
  let loseResponse = true;
  let functionMissing = true;
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_aprovar_posicao_ciclo_sair_fila') {
      if (functionMissing) return new Response(JSON.stringify({ code: 'PGRST202' }), { status: 404 });
      const body = JSON.parse(options.body);
      const state = rows.get(body.p_email).user_data.state;
      const purchase = state.positionPurchases.find((item) => item.id === body.p_purchase_id);
      const approvals = purchase.cycleApprovals || [];
      if (approvals.includes(body.p_position_index)) {
        return new Response(JSON.stringify({ balance: state.balance, cycleApprovals: approvals, cycleDepartures: purchase.cycleDepartures || [], duplicate: true }));
      }
      assert.equal(state.balance, body.p_previous_balance);
      state.balance += purchase.unitValue * purchase.quantity;
      purchase.cycleApprovals = [...approvals, body.p_position_index];
      purchase.cycleDepartures = [...(purchase.cycleDepartures || []), body.p_position_index];
      if (loseResponse) {
        loseResponse = false;
        throw new Error('Resposta perdida após gravação');
      }
      return new Response(JSON.stringify({ balance: state.balance, cycleApprovals: purchase.cycleApprovals, cycleDepartures: purchase.cycleDepartures, duplicate: false }));
    }
    if (table === 'amigos_usuarios' && options.method === 'GET') return new Response(JSON.stringify([...rows.values()]));
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') return new Response('[]');
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({ usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = await login(url, adminEmail);
  const approve = () => fetch(`${url}/api/admin/cycle-positions/approve`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: userEmail, purchaseId: 'five', positionIndex: 0, approvedAt: 123 })
  });
  assert.equal((await approve()).status, 503);
  assert.equal(rows.get(userEmail).user_data.state.balance, 12.5);
  functionMissing = false;
  assert.equal((await approve()).status, 503);
  const retry = await approve();
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { balance: 27.5, duplicate: true });
  assert.equal(rows.get(userEmail).user_data.state.balance, 27.5);
  assert.deepEqual(rows.get(userEmail).user_data.state.positionPurchases[0].cycleApprovals, [0]);
  assert.deepEqual(rows.get(userEmail).user_data.state.positionPurchases[0].cycleDepartures, [0]);
});

test('recompra adiciona uma vaga no fim da fila sem alterar saldo ou compra', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-repurchase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  for (const purchase of users[userEmail].state.positionPurchases) {
    if (purchase.status === 'pendente' && purchase.unitValue === 5) {
      Object.assign(purchase, { status: 'rejeitado', everApproved: true });
    }
  }
  const otherState = createInitialState();
  otherState.positionPurchases = [
    { id: 'other', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 2 }
  ];
  users['outro@example.com'] = { name: 'Outro', email: 'outro@example.com', passwordHash: users[userEmail].passwordHash, state: otherState };
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let server = createServer({ usersFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  let userCookie = await login(url(), userEmail);
  const post = (cookie, route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  for (const id of ['five', 'ten']) {
    assert.equal((await post(adminCookie, `/api/admin/purchases/${id}/status`, { status: 'aprovado' })).status, 200);
  }
  const overview = () => fetch(`${url()}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((response) => response.json());
  const before = await overview();
  const source = before.queueList[5].find((item) => item.purchaseId === 'five' && item.purchasePositionIndex === 1);
  const request = { email: userEmail, sourceType: 'purchase', sourceId: source.purchaseId, positionIndex: 1, approvedAt: source.approvedAt };
  const route = '/api/admin/cycle-repurchases/approve';
  assert.equal((await post(userCookie, route, request)).status, 403);
  assert.equal((await post(adminCookie, route, { ...request, positionIndex: 3 })).status, 409);
  const replies = await Promise.all([post(adminCookie, route, request), post(adminCookie, route, request)]);
  const results = await Promise.all(replies.map((response) => response.json()));
  assert.deepEqual(results.map((result) => result.duplicate).sort(), [false, true]);
  assert.equal(results[0].entry.id, results[1].entry.id);
  let after = await overview();
  assert.deepEqual(after.queueList[5].map((item) => item.position), [1, 2, 3, 4, 5, 6]);
  assert.equal(after.queueList[5][1].name, 'Outro');
  assert.equal(after.queueList[5][3].repurchaseApproved, true);
  assert.equal(after.queueList[5][5].entryType, 'reentry');
  assert.equal(after.queueList[5][5].purchasedPositions, 3);
  assert.equal(after.queueList[5][5].cycleApproved, false);
  assert.equal(after.queueList[5][5].repurchaseApproved, false);
  assert.equal(after.users.find((user) => user.email === userEmail).positionSummary.total, before.users.find((user) => user.email === userEmail).positionSummary.total);
  const publicQueues = await (await fetch(`${url()}/api/queues`, { headers: { Cookie: userCookie } })).json();
  assert.equal(publicQueues[5].length, 6);
  assert.equal(publicQueues[5][5].position, 6);
  assert.equal(publicQueues[5][5].purchasedPositions, 3);
  let state = await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 12.5);

  const tenSource = after.queueList[10][1];
  const tenRequest = { email: userEmail, sourceType: 'purchase', sourceId: tenSource.purchaseId, positionIndex: tenSource.purchasePositionIndex, approvedAt: tenSource.approvedAt };
  assert.equal((await post(adminCookie, route, tenRequest)).status, 409);
  after = await overview();
  assert.equal(after.queueList[10].length, 2);
  assert.equal((await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json()).balance, 12.5);

  const reentry = after.queueList[5][5];
  const nextRequest = { email: userEmail, sourceType: 'reentry', sourceId: reentry.purchaseId, positionIndex: 0, approvedAt: reentry.approvedAt };
  assert.equal((await post(adminCookie, route, nextRequest)).status, 200);
  after = await overview();
  assert.equal(after.queueList[5].length, 7);
  assert.equal(after.queueList[5][5].repurchaseApproved, true);
  assert.equal(after.queueList[5][6].purchasedPositions, 3);
  const approveReentry = { email: userEmail, entryId: reentry.purchaseId, approvedAt: reentry.approvedAt };
  const reentryRoute = '/api/admin/cycle-reentries/approve';
  assert.equal((await (await post(adminCookie, reentryRoute, approveReentry)).json()).balance, 27.5);
  assert.equal((await (await post(adminCookie, reentryRoute, approveReentry)).json()).duplicate, true);
  const approveOriginal = { email: userEmail, purchaseId: source.purchaseId, positionIndex: 1, approvedAt: source.approvedAt };
  assert.equal((await (await post(adminCookie, '/api/admin/cycle-positions/approve', approveOriginal)).json()).balance, 42.5);
  const originalNow = Date.now;
  try {
    Date.now = () => 1;
    assert.equal((await post(adminCookie, '/api/admin/purchases/two/status', { status: 'aprovado' })).status, 200);
  } finally {
    Date.now = originalNow;
  }
  after = await overview();
  assert.deepEqual(after.queueList[5].slice(-2).map((item) => item.purchaseId), ['two', 'two']);

  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  userCookie = await login(url(), userEmail);
  assert.equal((await (await post(adminCookie, route, request)).json()).duplicate, true);
  assert.equal((await (await post(adminCookie, reentryRoute, approveReentry)).json()).duplicate, true);
  state = await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 42.5);
  after = await overview();
  assert.equal(after.queueList[5].length, 8);
  assert.equal(after.queueList[5].find((item) => item.purchaseId === reentry.purchaseId).cycleApproved, true);
  assert.equal((await post(adminCookie, '/api/admin/purchases/single/status', { status: 'aprovado' })).status, 200);
  after = await overview();
  const single = after.queueList[5].find((item) => item.purchaseId === 'single');
  const singleRequest = { email: userEmail, sourceType: 'purchase', sourceId: 'single', positionIndex: 0, approvedAt: single.approvedAt };
  assert.equal((await post(adminCookie, route, singleRequest)).status, 200);
  after = await overview();
  assert.equal(after.queueList[5].at(-1).purchasedPositions, 1);
  assert.equal((await (await fetch(`${url()}/api/state`, { headers: { Cookie: userCookie } })).json()).balance, 42.5);
});

test('recupera recompra e aprovação de vaga após respostas perdidas do Supabase', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-repurchase-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases[0] = {
    id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 123, balanceCredited: false
  };
  const rows = new Map(Object.entries(users).map(([email, user]) => [email, {
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }]));
  let loseRepurchase = true;
  let loseApproval = true;
  let repurchaseFunctionInstalled = false;
  let approvalFunctionInstalled = false;
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_aprovar_recompra_ciclo_quantidade') {
      if (!repurchaseFunctionInstalled) return new Response(JSON.stringify({ code: 'PGRST202' }), { status: 404 });
      const body = JSON.parse(options.body);
      const state = rows.get(body.p_email).user_data.state;
      const reentries = state.cycleReentries || [];
      const existing = reentries.find((item) => item.sourceType === body.p_source_type &&
        item.sourceId === body.p_source_id && item.sourcePositionIndex === body.p_source_position_index);
      if (existing) return new Response(JSON.stringify({ entry: existing, reentries, duplicate: true }));
      const entry = {
        id: body.p_entry_id, sourceType: body.p_source_type, sourceId: body.p_source_id,
        sourcePositionIndex: body.p_source_position_index, approvedAt: body.p_approved_at,
        unitValue: 5, quantity: 3, cycleApproved: false
      };
      state.cycleReentries = [...reentries, entry];
      if (loseRepurchase) {
        loseRepurchase = false;
        throw new Error('Resposta da recompra perdida');
      }
      return new Response(JSON.stringify({ entry, reentries: state.cycleReentries, duplicate: false }));
    }
    if (table === 'amigos_aprovar_vaga_recompra_total') {
      if (!approvalFunctionInstalled) return new Response(JSON.stringify({ code: 'PGRST202' }), { status: 404 });
      const body = JSON.parse(options.body);
      const state = rows.get(body.p_email).user_data.state;
      const entry = state.cycleReentries.find((item) => item.id === body.p_entry_id);
      if (entry.cycleApproved) {
        return new Response(JSON.stringify({ balance: state.balance, reentries: state.cycleReentries, duplicate: true }));
      }
      assert.equal(state.balance, body.p_previous_balance);
      state.balance += entry.unitValue * entry.quantity;
      entry.cycleApproved = true;
      if (loseApproval) {
        loseApproval = false;
        throw new Error('Resposta da vaga perdida');
      }
      return new Response(JSON.stringify({ balance: state.balance, reentries: state.cycleReentries, duplicate: false }));
    }
    if (table === 'amigos_usuarios' && options.method === 'GET') return new Response(JSON.stringify([...rows.values()]));
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') return new Response('[]');
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({ usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = await login(url, adminEmail);
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const request = { email: userEmail, sourceType: 'purchase', sourceId: 'five', positionIndex: 0, approvedAt: 123 };
  const route = '/api/admin/cycle-repurchases/approve';
  assert.equal((await post(route, request)).status, 503);
  assert.equal(rows.get(userEmail).user_data.state.balance, 12.5);
  assert.equal(rows.get(userEmail).user_data.state.cycleReentries, undefined);
  repurchaseFunctionInstalled = true;
  assert.equal((await post(route, request)).status, 503);
  const retried = await (await post(route, request)).json();
  assert.equal(retried.duplicate, true);
  assert.equal(retried.entry.quantity, 3);
  assert.equal(rows.get(userEmail).user_data.state.cycleReentries.length, 1);
  const approval = { email: userEmail, entryId: retried.entry.id, approvedAt: retried.entry.approvedAt };
  const approvalRoute = '/api/admin/cycle-reentries/approve';
  assert.equal((await post(approvalRoute, approval)).status, 503);
  assert.equal(rows.get(userEmail).user_data.state.balance, 12.5);
  approvalFunctionInstalled = true;
  assert.equal((await post(approvalRoute, approval)).status, 503);
  const approved = await (await post(approvalRoute, approval)).json();
  assert.deepEqual(approved, { balance: 27.5, duplicate: true });
  assert.equal(rows.get(userEmail).user_data.state.balance, 27.5);
});

test('recupera etapa 3 gravada no Supabase após perda de resposta sem duplicar crédito', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-stage3-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = users[userEmail].state;
  state.positionPurchases[0] = {
    id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 123, balanceCredited: false
  };
  state.cycleReentries = [{
    id: 'slot', sourceType: 'purchase', sourceId: 'five', sourcePositionIndex: 0,
    unitValue: 5, quantity: 3, approvedAt: 124, cycleApproved: false
  }];
  const rows = new Map(Object.entries(users).map(([email, user]) => [email, {
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }]));
  let installed = false;
  let loseResponse = true;
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_aprovar_etapa3_ciclo') {
      if (!installed) return new Response(JSON.stringify({ code: 'PGRST202' }), { status: 404 });
      const body = JSON.parse(options.body);
      const savedState = rows.get(body.p_email).user_data.state;
      const entry = savedState.cycleReentries.find((item) => item.id === body.p_entry_id);
      if (entry.stage3Approved) {
        return new Response(JSON.stringify({ balance: savedState.balance, reentries: savedState.cycleReentries, duplicate: true }));
      }
      assert.equal(body.p_expected_credit, 30);
      assert.equal(body.p_previous_balance, savedState.balance);
      savedState.balance += 30;
      entry.stage3Approved = true;
      if (loseResponse) { loseResponse = false; throw new Error('Resposta da etapa 3 perdida'); }
      return new Response(JSON.stringify({ balance: savedState.balance, reentries: savedState.cycleReentries, duplicate: false }));
    }
    if (table === 'amigos_usuarios' && options.method === 'GET') return new Response(JSON.stringify([...rows.values()]));
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') return new Response('[]');
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({ usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = await login(url, adminEmail);
  const approve = () => fetch(`${url}/api/admin/cycle-stage3/approve`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: userEmail, entryId: 'slot', approvedAt: 124 })
  });
  assert.equal((await approve()).status, 503);
  assert.equal(state.balance, 12.5);
  installed = true;
  assert.equal((await approve()).status, 503);
  assert.deepEqual(await (await approve()).json(), { balance: 42.5, duplicate: true });
  assert.equal(state.balance, 42.5);
  assert.equal(state.cycleReentries[0].stage3Approved, true);
});

test('mantém vagas de recompra antigas sem quantidade como uma posição', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-legacy-reentry-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = users[userEmail].state;
  state.positionPurchases[0] = {
    id: 'five', unitValue: 5, quantity: 3, status: 'aprovado', approvedAt: 123, balanceCredited: false
  };
  state.cycleReentries = [{
    id: 'legacy-reentry', sourceType: 'purchase', sourceId: 'five', sourcePositionIndex: 0,
    unitValue: 5, approvedAt: 124, cycleApproved: false
  }];
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = await login(url, adminEmail);
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const overview = () => fetch(`${url}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((response) => response.json());
  const before = await overview();
  const oldEntry = before.queueList[5].find((item) => item.purchaseId === 'legacy-reentry');
  assert.equal(oldEntry.purchasedPositions, 1);
  const repurchase = await post('/api/admin/cycle-repurchases/approve', {
    email: userEmail, sourceType: 'reentry', sourceId: 'legacy-reentry', positionIndex: 0, approvedAt: 124
  });
  assert.equal(repurchase.status, 200);
  assert.equal((await repurchase.json()).entry.quantity, 1);
  assert.equal((await overview()).queueList[5].at(-1).purchasedPositions, 1);
  const approval = await post('/api/admin/cycle-reentries/approve', {
    email: userEmail, entryId: 'legacy-reentry', approvedAt: 124
  });
  assert.equal((await approval.json()).balance, 17.5);
  const stage3 = await post('/api/admin/cycle-stage3/approve', {
    email: userEmail, entryId: 'legacy-reentry', approvedAt: 124
  });
  assert.equal((await stage3.json()).balance, 32.5);
  const stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(stored.users[userEmail].state.cycleReentries[0].quantity, undefined);
  const cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(cash.totalExitsCents, '3500');
  assert.deepEqual(cash.entries.map((entry) => entry.amount_cents).sort((a, b) => a - b), [500, 3000]);
});

test('modo automático respeita ordem, saldo, bloqueio Pix e desbloqueio por compra correspondente', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-auto-cash-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'five', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false },
    { id: 'wrong', unitValue: 10, quantity: 1, status: 'pendente' },
    { id: 'matching', unitValue: 5, quantity: 1, status: 'rejeitado', everApproved: true }
  ];
  users[userEmail].state.balance = 0;
  const otherState = createInitialState();
  otherState.positionPurchases = [
    { id: 'ten', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 2, balanceCredited: false }
  ];
  users['outro@example.com'] = { name: 'Outro', email: 'outro@example.com', passwordHash: users[userEmail].passwordHash, state: otherState };
  await fs.writeFile(usersFilePath, JSON.stringify({
    users,
    paymentPlans: { 5: { qrCodeSrc: 'https://example.com/qr5.png', copyPasteCode: 'pix-5' } },
    cashPurchaseEntries: [{ id: 'opening', type: 'entrada', amount_cents: 1500,
      description: 'Aporte', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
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
  let adminCookie = await login(url(), adminEmail);
  const get = (route) => fetch(`${url()}${route}`, { headers: { Cookie: adminCookie } }).then((response) => response.json());
  const post = (route, body) => fetch(`${url()}${route}`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('A automação não atingiu o estado esperado.');
  };
  assert.equal((await get('/api/admin/cash')).automaticEnabled, false);
  assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
  let cash = await waitFor(async () => {
    const result = await get('/api/admin/cash');
    return result.totalExitsCents === '1500' && result;
  });
  assert.equal(cash.entries.filter((item) => item.description.startsWith('Automático — Etapa 1')).length, 2);
  let overview = await get('/api/admin/overview');
  assert.equal(overview.queueList[5][0].entryType, 'reentry');
  assert.equal(overview.queueList[10][0].entryType, 'reentry');
  assert.equal((await get('/api/admin/cash')).totalEntriesCents, '1500');
  assert.equal((await post('/api/admin/cash', {
    type: 'entrada', amount: '10', description: 'Aporte', occurredAt: '2026-01-02T00:00:00.000Z'
  })).status, 201);
  await waitFor(async () => {
    const result = await get('/api/admin/overview');
    return result.users.find((item) => item.email === userEmail).manualCycleBlock?.active && result;
  });
  cash = await get('/api/admin/cash');
  assert.equal(cash.totalExitsCents, '2500');
  assert.equal(cash.entries.filter((item) => item.description.startsWith('Automático — Etapa 3')).length, 1);
  const approve = (id) => post(`/api/admin/purchases/${id}/status`, { status: 'aprovado' });
  assert.equal((await approve('wrong')).status, 200);
  overview = await get('/api/admin/overview');
  assert.equal(overview.users.find((item) => item.email === userEmail).manualCycleBlock.active, true);
  assert.equal((await approve('matching')).status, 200);
  overview = await get('/api/admin/overview');
  assert.equal(overview.users.find((item) => item.email === userEmail).manualCycleBlock.active, false);

  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  assert.equal((await get('/api/admin/cash')).automaticEnabled, true);
  assert.equal((await post('/api/admin/cash/automatic', { enabled: false })).status, 200);
  assert.equal((await post('/api/admin/cash', {
    type: 'entrada', amount: '20', description: 'Outro aporte', occurredAt: '2026-01-03T00:00:00.000Z'
  })).status, 201);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await get('/api/admin/cash')).totalExitsCents, '2500');
  assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
  await waitFor(async () => (await get('/api/admin/cash')).automaticStatus.includes('Configure o Pix'));
  overview = await get('/api/admin/overview');
  assert.notEqual(overview.users.find((item) => item.email === 'outro@example.com').manualCycleBlock?.active, true);
  const plans = Object.fromEntries([...overview.paymentPlans, ...overview.extraPaymentPlans].map((item) =>
    [item.unitValue, { qrCodeSrc: item.qrCodeSrc, copyPasteCode: item.copyPasteCode }]));
  plans[10] = { qrCodeSrc: 'https://example.com/qr10.png', copyPasteCode: 'pix-10' };
  assert.equal((await post('/api/admin/payment-plans', { paymentPlans: plans })).status, 200);
  await waitFor(async () => {
    const result = await get('/api/admin/overview');
    return result.users.find((item) => item.email === 'outro@example.com').manualCycleBlock?.active && result;
  });
  cash = await waitFor(async () => {
    const result = await get('/api/admin/cash');
    return result.totalExitsCents === '5500' && result.automaticStatus.includes('Saldo insuficiente') && result;
  });
  assert.ok(BigInt(cash.totalEntriesCents) >= BigInt(cash.totalExitsCents));
});

test('automação para em empate e retoma com quantidade da compra após excluir posição', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-auto-tie-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[userEmail].state.positionPurchases = [
    { id: 'quantity', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 1, balanceCredited: false }
  ];
  users[userEmail].state.balance = 0;
  const otherState = createInitialState();
  otherState.positionPurchases = [
    { id: 'tie', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false }
  ];
  users['outro@example.com'] = { name: 'Outro', email: 'outro@example.com', passwordHash: users[userEmail].passwordHash, state: otherState };
  await fs.writeFile(usersFilePath, JSON.stringify({
    users,
    cashPurchaseEntries: [{ id: 'opening', type: 'entrada', amount_cents: 2000,
      description: 'Aporte', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const get = (route) => fetch(`${url}${route}`, { headers: { Cookie: cookie } }).then((response) => response.json());
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('A automação não atingiu o estado esperado.');
  };
  assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
  await waitFor(async () => (await get('/api/admin/cash')).automaticStatus.includes('mesma data'));
  assert.equal((await get('/api/admin/cash')).totalExitsCents, '0');
  assert.equal((await post('/api/admin/cycle-positions/delete', {
    email: 'outro@example.com', sourceType: 'purchase', sourceId: 'tie', positionIndex: 0, approvedAt: 1
  })).status, 200);
  await waitFor(async () => (await get('/api/admin/cash')).totalExitsCents === '2000');
  const overview = await get('/api/admin/overview');
  const userCookie = await login(url, userEmail);
  const state = await (await fetch(`${url}/api/state`, { headers: { Cookie: userCookie } })).json();
  assert.equal(state.balance, 20);
  assert.deepEqual(state.cycleReentries.map((item) => item.quantity), [2, 2]);
  assert.equal(overview.queueList[5].length, 2);
});

test('etapa 3 automática não processa posição bloqueada no topo', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-auto-block-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = users[userEmail].state;
  state.balance = 0;
  state.positionPurchases = [{
    id: 'initial', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1,
    balanceCredited: false, cycleApprovals: [0], cycleDepartures: [0]
  }];
  state.cycleReentries = [{
    id: 'reentry', sourceType: 'purchase', sourceId: 'initial', sourcePositionIndex: 0,
    unitValue: 5, quantity: 1, approvedAt: 2, cycleApproved: false
  }];
  state.manualCycleBlock = {
    active: true, id: 'old-block', sourceType: 'purchase', sourceId: 'initial',
    positionIndex: 0, approvedAt: 1, unitValue: 5, quantity: 1, amount: 5
  };
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, paymentPlans: { 5: { qrCodeSrc: 'https://example.com/qr.png', copyPasteCode: 'pix-5' } },
    cashPurchaseEntries: [{ id: 'opening', type: 'entrada', amount_cents: 1000,
      description: 'Aporte', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const get = (route) => fetch(`${url}${route}`, { headers: { Cookie: cookie } }).then((response) => response.json());
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('A automação não atingiu o estado esperado.');
  };
  assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
  await waitFor(async () => {
    const result = await get('/api/admin/cash');
    return result.automaticStatus.includes('Não há posições');
  });
  assert.equal((await get('/api/admin/cash')).totalExitsCents, '0');
  const overview = await get('/api/admin/overview');
  const block = overview.users.find((item) => item.email === userEmail).manualCycleBlock;
  assert.deepEqual(block, state.manualCycleBlock);
  assert.equal(overview.queueList[5].length, 1);
  assert.equal(overview.queueList[5][0].stage3Approved, false);
  const userCookie = await login(url, userEmail);
  assert.equal((await fetch(`${url}/api/queues`, { headers: { Cookie: userCookie } })).status, 423);
});

test('fila pública e automático de R$ 5 pulam topo bloqueado sem alterar R$ 10 ou o histórico', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-auto-block-stage1-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = users[userEmail].state;
  state.balance = 0;
  state.positionPurchases = [
    { id: 'initial', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false },
    { id: 'ten', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 3, balanceCredited: false },
    { id: 'matching', unitValue: 5, quantity: 1, status: 'rejeitado', everApproved: true }
  ];
  state.manualCycleBlock = {
    active: true, id: 'block', sourceType: 'purchase', sourceId: 'initial',
    positionIndex: 0, approvedAt: 1, unitValue: 5, quantity: 1, amount: 5
  };
  const nextState = createInitialState();
  nextState.balance = 0;
  nextState.positionPurchases = [{
    id: 'next', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 2, balanceCredited: false
  }];
  users['next@example.com'] = {
    name: 'Próximo', email: 'next@example.com', passwordHash: users[userEmail].passwordHash, state: nextState
  };
  await fs.writeFile(usersFilePath, JSON.stringify({
    users,
    cashPurchaseEntries: [{ id: 'opening', type: 'entrada', amount_cents: 500,
      description: 'Aporte', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const userCookie = await login(url, userEmail);
  const nextCookie = await login(url, 'next@example.com');
  const get = (route) => fetch(`${url}${route}`, { headers: { Cookie: cookie } }).then((response) => response.json());
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('A automação não atingiu o estado esperado.');
  };

  const queuesWhileBlocked = await get('/api/queues');
  assert.deepEqual(queuesWhileBlocked[5].map((entry) => [entry.position, entry.name, entry.blocked]), [
    [1, 'Pessoa', true], [2, 'Próximo', false]
  ]);
  assert.deepEqual(queuesWhileBlocked[10].map((entry) => [entry.position, entry.name]), [[1, 'Pessoa']]);
  assert.equal(Object.hasOwn(queuesWhileBlocked[10][0], 'blocked'), false);
  assert.equal((await post('/api/admin/cash/automatic', { enabled: true })).status, 200);
  const cash = await waitFor(async () => {
    const result = await get('/api/admin/cash');
    return result.totalExitsCents === '500' && result.automaticStatus.includes('Saldo insuficiente') && result;
  });
  assert.equal(cash.totalEntriesCents, '500');
  assert.equal(cash.entries.filter((item) => item.description.startsWith('Automático — Etapa 1')).length, 1);
  let overview = await get('/api/admin/overview');
  assert.deepEqual(overview.users.find((item) => item.email === userEmail).manualCycleBlock, state.manualCycleBlock);
  assert.deepEqual(overview.queueList[5].map((item) => item.email), [userEmail, 'next@example.com']);
  const userState = await fetch(`${url}/api/state`, { headers: { Cookie: userCookie } });
  assert.equal(userState.status, 200);
  assert.equal((await userState.json()).balance, 0);
  const nextUserState = await fetch(`${url}/api/state`, { headers: { Cookie: nextCookie } });
  assert.equal((await nextUserState.json()).balance, 5);
  const queuesAfterAutomatic = await get('/api/queues');
  assert.deepEqual(queuesAfterAutomatic[5].map((entry) => [entry.position, entry.name, entry.blocked]), [
    [1, 'Pessoa', true], [2, 'Próximo', false]
  ]);
  assert.equal((await fetch(`${url}/api/queues`, { headers: { Cookie: userCookie } })).status, 423);
  assert.equal((await post('/api/admin/cycle-block', {
    email: userEmail, active: false, blockId: 'block'
  })).status, 200);
  const queuesAfterUnlock = await get('/api/queues');
  assert.deepEqual(queuesAfterUnlock[5].map((entry) => [entry.position, entry.blocked]), [[1, false], [2, false]]);
  overview = await get('/api/admin/overview');
  assert.ok(overview.cycleQueueList[5].some((entry) => entry.purchaseId === 'initial'));
  assert.ok(overview.cycleQueueList[5].some((entry) => entry.purchaseId === 'next' && entry.position === null));
});

test('etapa 3 consolidada preserva bloqueios manuais e de próximo ciclo', async (context) => {
  for (const kind of ['manual', 'next-cycle']) {
    await context.test(kind, async (scenario) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-consolidated-block-'));
      const usersFilePath = path.join(directory, 'users.json');
      const users = makeUsers();
      const state = users[userEmail].state;
      state.balance = 0;
      state.positionPurchases = [{
        id: 'initial', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1,
        balanceCredited: false, consolidatedQueue: true, cycleApprovals: [0], cycleDepartures: [0]
      }];
      state.cycleReentries = [{
        id: 'reentry', sourceType: 'purchase', sourceId: 'initial', sourcePositionIndex: 0,
        unitValue: 5, quantity: 1, approvedAt: 2, cycleApproved: false
      }];
      if (kind === 'manual') {
        state.manualCycleBlock = {
          active: true, id: 'existing', sourceType: 'purchase', sourceId: 'initial',
          positionIndex: 0, approvedAt: 1, unitValue: 5, quantity: 1, amount: 5
        };
      } else {
        state.needsNextCycle = true;
      }
      await fs.writeFile(usersFilePath, JSON.stringify({
        users, paymentPlans: { 5: { checkout_url: 'https://example.test/checkout' } },
        cashPurchaseEntries: [{ id: 'opening', type: 'entrada', amount_cents: 1500,
          description: 'Aporte', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
      }));
      const server = createServer({ usersFilePath, supabaseEnabled: false });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      scenario.after(async () => {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await fs.rm(directory, { recursive: true, force: true });
      });
      const url = `http://127.0.0.1:${server.address().port}`;
      const adminCookie = await login(url, adminEmail);
      const userCookie = await login(url, userEmail);
      assert.equal((await fetch(`${url}/api/admin/cash/automatic`, {
        method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true })
      })).status, 200);
      let cash;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: adminCookie } })).json();
        if (cash.automaticStatus.includes('Não há posições')) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(cash.totalExitsCents, '0');
      const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users[userEmail].state;
      assert.deepEqual(persisted.manualCycleBlock, state.manualCycleBlock);
      assert.equal(persisted.needsNextCycle, state.needsNextCycle);
      assert.notEqual(persisted.cycleReentries[0].stage3Approved, true);
      const overview = await (await fetch(`${url}/api/admin/overview`, { headers: { Cookie: adminCookie } })).json();
      assert.equal(overview.queueList[5].length, 1);
      assert.equal((await fetch(`${url}/api/queues`, { headers: { Cookie: userCookie } })).status, 423);
    });
  }
});

test('automático separado de R$ 10 libera posição e preserva bloqueio existente', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-block-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = users[userEmail].state;
  state.balance = 0;
  state.positionPurchases = [{ id: 'head', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false }];
  state.manualCycleBlock = {
    active: true, id: 'existing', sourceType: 'purchase', sourceId: 'head',
    positionIndex: 0, approvedAt: 1, unitValue: 10, quantity: 1, amount: 10
  };
  for (let n = 1; n <= 2; n += 1) {
    const email = `ten-block-${n}@example.com`;
    const other = createInitialState();
    other.positionPurchases = [{ id: `other-${n}`, unitValue: 10, quantity: 1,
      status: 'aprovado', approvedAt: n + 1, balanceCredited: false }];
    users[email] = { email, name: 'Outro', passwordHash: users[userEmail].passwordHash, state: other };
  }
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, cashTen: { enabled: true, startIndex: 0 },
    cashPurchaseEntries: [{ id: 'opening', type: 'entrada', amount_cents: 1500, cycleUnitValue: 10,
      description: 'Aporte', occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }]
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  let cash;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: cookie } })).json();
    if (cash.tenExitsCents === '1000') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(cash.tenExitsCents, '1000');
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users[userEmail].state;
  assert.deepEqual(persisted.manualCycleBlock, state.manualCycleBlock);
  assert.deepEqual(persisted.positionPurchases[0].cycleDepartures, [0]);
});

test('modo automático envia a primeira posição ao processamento transacional do Supabase', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-auto-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  const state = users[userEmail].state;
  state.balance = 0;
  users[adminEmail].referralCode = 'ADMIN';
  users[userEmail].referralCode = 'USER';
  state.positionPurchases = [
    { id: 'initial', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false }
  ];
  const rows = Object.entries(users).map(([email, user]) => ({
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }));
  const calls = [];
  let enabled = false;
  let exits = 0;
  const jsonResponse = (value) => new Response(JSON.stringify(value), { status: 200 });
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_usuarios' && options.method === 'GET') return jsonResponse(rows);
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') {
      return jsonResponse([]);
    }
    if (table === 'amigos_caixa_configuracao') {
      if (options.method === 'PATCH') enabled = JSON.parse(options.body).automatico;
      return jsonResponse([{ automatico: enabled }]);
    }
    if (table === 'amigos_caixa_resumo') {
      return jsonResponse({ totalEntriesCents: '500', totalExitsCents: String(exits) });
    }
    if (table === 'amigos_caixa' && options.method === 'GET') return jsonResponse([]);
    if (table === 'amigos_caixa_automatico_passo') {
      const body = JSON.parse(options.body);
      calls.push(body);
      const updated = structuredClone(state);
      updated.balance = 5;
      updated.positionPurchases[0].cycleApprovals = [0];
      updated.positionPurchases[0].cycleDepartures = [0];
      updated.cycleReentries = [{
        id: 'reentry', sourceType: 'purchase', sourceId: 'initial', sourcePositionIndex: 0,
        unitValue: 5, quantity: 1, approvedAt: 2, cycleApproved: false
      }];
      exits = 500;
      return jsonResponse({ status: 'processed', email: userEmail, state: updated });
    }
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  const server = createServer({
    usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret-key', fetchImpl
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = await login(url, adminEmail);
  const toggle = await fetch(`${url}/api/admin/cash/automatic`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true })
  });
  assert.equal(toggle.status, 200);
  let cash;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: cookie } })).json();
    if (cash.automaticStatus.includes('Saldo insuficiente')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(cash.automaticStatus, /Saldo insuficiente/);
  assert.equal(calls.length, 1);
  assert.deepEqual({
    email: calls[0].p_email, type: calls[0].p_type, id: calls[0].p_id,
    index: calls[0].p_index, time: calls[0].p_time
  }, { email: userEmail, type: 'purchase', id: 'initial', index: 0, time: 1 });
  const overview = await (await fetch(`${url}/api/admin/overview`, { headers: { Cookie: cookie } })).json();
  assert.equal(overview.queueList[5][0].entryType, 'reentry');
  assert.equal(cash.totalExitsCents, '500');
});

test('reset de testes exige ADM e confirmação, preserva configurações e persiste após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-reset-tests-'));
  const usersFilePath = path.join(directory, 'users.json');
  const cashFilePath = path.join(directory, 'caixa.json');
  const users = makeUsers();
  const state = users[userEmail].state;
  const until = Date.now() + 600000;
  state.balance = 42;
  state.positionPurchases = [{
    id: 'initial', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1,
    balanceCredited: false, cycleApprovals: [0]
  }, { id: 'pending', unitValue: 5, quantity: 1, status: 'pendente' }];
  state.cycleReentries = [{
    id: 'reentry', sourceType: 'purchase', sourceId: 'initial', sourcePositionIndex: 0,
    unitValue: 5, quantity: 1, approvedAt: 2, cycleApproved: false
  }];
  state.cycleDeletions = [{ sourceType: 'reentry', sourceId: 'reentry', positionIndex: 0, approvedAt: 2 }];
  state.manualCycleBlock = {
    active: true, id: 'block', sourceType: 'purchase', sourceId: 'initial',
    positionIndex: 0, approvedAt: 1, unitValue: 5, quantity: 1, amount: 5
  };
  state.needsNextCycle = true;
  state.positions = [{ id: 8, stage: 1, status: 'active' }];
  state.dailyPositionPurchases = [{ date: '2026-01-01', count: 1 }];
  state.positionPurchaseCooldownStartedAt = until - 120000;
  state.positionPurchaseCooldownUntil = until;
  users[userEmail].pixKey = { type: 'email', value: 'pix@example.com' };
  users[userEmail].withdrawals = [{ id: 'preserved' }];
  users[adminEmail].state.balance = 99;
  users[adminEmail].state.positionPurchases = [{ id: 'admin-pending', unitValue: 5, quantity: 1, status: 'pendente' }];
  const paymentPlans = { 5: { qrCodeSrc: 'https://example.com/qr.png', copyPasteCode: 'pix-5' } };
  const cashEntry = (id, type, amount) => ({ id, type, amount_cents: amount, description: id,
    occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' });
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, paymentPlans, cashAutomaticEnabled: true, cashPurchaseEntries: [cashEntry('purchase', 'entrada', 500)]
  }));
  await fs.writeFile(cashFilePath, JSON.stringify([cashEntry('manual', 'saida', 100)]));
  let server = createServer({ usersFilePath, cashFilePath, supabaseEnabled: false });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let adminCookie = await login(url(), adminEmail);
  const userCookie = await login(url(), userEmail);
  const reset = (cookie, body, contentType = 'application/json') => fetch(`${url()}/api/admin/cash/reset-tests`, {
    method: 'POST', headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': contentType },
    body: JSON.stringify(body)
  });
  assert.equal((await reset(null, { confirm: true })).status, 401);
  assert.equal((await reset(userCookie, { confirm: true })).status, 403);
  assert.equal((await reset(adminCookie, {})).status, 400);
  assert.equal((await reset(adminCookie, { confirm: true }, 'text/plain')).status, 400);
  assert.equal((await reset(adminCookie, { confirm: true })).status, 200);
  const get = (route) => fetch(`${url()}${route}`, { headers: { Cookie: adminCookie } }).then((response) => response.json());
  let cash = await get('/api/admin/cash');
  assert.equal(cash.automaticEnabled, true);
  assert.equal(cash.totalEntriesCents, '0');
  assert.equal(cash.totalExitsCents, '0');
  assert.deepEqual(cash.entries, []);
  const overview = await get('/api/admin/overview');
  assert.deepEqual(overview.queueList, { 5: [], 10: [] });
  assert.deepEqual(overview.cycleQueueList, { 5: [], 10: [] });
  assert.equal((await fetch(`${url()}/api/queues`, { headers: { Cookie: userCookie } })).status, 200);
  let stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(stored.users[adminEmail].state.balance, 99);
  assert.equal(stored.users[userEmail].state.balance, 0);
  assert.deepEqual(stored.users[userEmail].state.positionPurchases, []);
  assert.deepEqual(stored.users[userEmail].state.cycleReentries, []);
  assert.deepEqual(stored.users[userEmail].state.cycleDeletions, []);
  assert.deepEqual(stored.users[userEmail].state.positions, []);
  assert.deepEqual(stored.users[userEmail].state.dailyPositionPurchases, []);
  assert.equal(stored.users[userEmail].state.needsNextCycle, false);
  assert.equal(stored.users[userEmail].state.manualCycleBlock, undefined);
  assert.equal(stored.users[userEmail].state.positionPurchaseCooldownUntil, until);
  assert.equal(stored.users[userEmail].state.positionPurchaseCooldownStartedAt, until - 120000);
  assert.deepEqual(stored.users[userEmail].pixKey, users[userEmail].pixKey);
  assert.deepEqual(stored.users[userEmail].withdrawals, users[userEmail].withdrawals);
  assert.equal(stored.users[userEmail].passwordHash, users[userEmail].passwordHash);
  assert.deepEqual(stored.paymentPlans[5], paymentPlans[5]);
  assert.deepEqual(JSON.parse(await fs.readFile(cashFilePath, 'utf8')), []);

  assert.equal((await fetch(`${url()}/api/admin/cash`, {
    method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'entrada', amount: '3', description: 'Novo aporte', occurredAt: '2026-01-01T00:00:00.000Z' })
  })).status, 201);
  await close();
  server = createServer({ usersFilePath, cashFilePath, supabaseEnabled: false });
  await start();
  adminCookie = await login(url(), adminEmail);
  cash = await get('/api/admin/cash');
  assert.equal(cash.automaticEnabled, true);
  assert.equal(cash.totalEntriesCents, '300');
  assert.equal(cash.totalExitsCents, '0');
  assert.equal(cash.entries.length, 1);
  stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(stored.users[userEmail].state.balance, 0);
});

test('reset no Supabase usa uma única operação e não altera o estado local se a operação falhar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-reset-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const users = makeUsers();
  users[adminEmail].referralCode = 'ADMIN';
  users[userEmail].referralCode = 'USER';
  users[adminEmail].state.balance = 12;
  users[userEmail].state.balance = 30;
  users[userEmail].state.positionPurchases = [{
    id: 'initial', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false
  }];
  const rows = Object.entries(users).map(([email, user]) => ({
    email, name: user.name, cpf: null, pix_key: null, user_data: structuredClone(user)
  }));
  let cash = [{ id: 'entry', type: 'entrada', amount_cents: 500, description: 'teste',
    occurred_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' }];
  let failReset = true;
  let resetCalls = 0;
  let resetGate = null;
  let resetStarted = null;
  const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status });
  const fetchImpl = async (input, options) => {
    const table = new URL(input).pathname.split('/').pop();
    if (table === 'amigos_usuarios' && options.method === 'GET') return jsonResponse(rows);
    if (table === 'amigos_usuarios' && options.method === 'POST') {
      for (const row of JSON.parse(options.body)) {
        const index = rows.findIndex((item) => item.email === row.email);
        if (index < 0) rows.push(row);
        else rows[index] = row;
      }
      return new Response(null, { status: 201 });
    }
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(table) && options.method === 'GET') return jsonResponse([]);
    if (table === 'amigos_caixa_configuracao') return jsonResponse([{ automatico: false }]);
    if (table === 'amigos_caixa_resumo') {
      return jsonResponse({ totalEntriesCents: String(cash.reduce((sum, item) => sum + item.amount_cents, 0)), totalExitsCents: '0' });
    }
    if (table === 'amigos_caixa' && options.method === 'GET') return jsonResponse(cash);
    if (table === 'amigos_zerar_testes' && options.method === 'POST') {
      resetCalls += 1;
      assert.deepEqual(JSON.parse(options.body), {});
      if (failReset) return jsonResponse({ message: 'Função indisponível' }, 404);
      if (resetGate) {
        resetStarted();
        await resetGate;
      }
      const states = {};
      for (const row of rows) {
        const state = row.user_data.state;
        Object.assign(state, {
          positionPurchases: [], cycleReentries: [], cycleDeletions: [],
          positions: [], dailyPositionPurchases: [], needsNextCycle: false
        });
        if (row.email !== adminEmail) state.balance = 0;
        delete state.manualCycleBlock;
        delete state.creditCycles;
        states[row.email] = state;
      }
      cash = [];
      return jsonResponse({ states });
    }
    throw new Error(`Chamada Supabase inesperada: ${table} ${options.method}`);
  };
  let server = createServer({
    usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret-key', fetchImpl
  });
  const start = () => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await start();
  context.after(async () => {
    if (server.listening) await close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = () => `http://127.0.0.1:${server.address().port}`;
  let cookie = await login(url(), adminEmail);
  const reset = () => fetch(`${url()}/api/admin/cash/reset-tests`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true })
  });
  const get = (route) => fetch(`${url()}${route}`, { headers: { Cookie: cookie } }).then((response) => response.json());
  assert.equal((await reset()).status, 503);
  assert.equal((await get('/api/admin/overview')).queueList[5].length, 1);
  assert.equal((await get('/api/admin/cash')).totalEntriesCents, '500');
  failReset = false;
  assert.equal((await reset()).status, 200);
  assert.equal(resetCalls, 2);
  assert.equal((await get('/api/admin/overview')).queueList[5].length, 0);
  assert.equal((await get('/api/admin/cash')).totalEntriesCents, '0');
  assert.equal(rows.find((row) => row.email === userEmail).user_data.state.balance, 0);
  assert.equal(rows.find((row) => row.email === adminEmail).user_data.state.balance, 12);
  await close();
  server = createServer({
    usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret-key', fetchImpl
  });
  await start();
  cookie = await login(url(), adminEmail);
  assert.equal((await get('/api/admin/overview')).queueList[5].length, 0);
  assert.equal((await get('/api/admin/cash')).automaticEnabled, false);

  const userCookie = await login(url(), userEmail);
  let releaseReset;
  resetGate = new Promise((resolve) => { releaseReset = resolve; });
  const started = new Promise((resolve) => { resetStarted = resolve; });
  const resetting = reset();
  await started;
  const purchase = fetch(`${url()}/api/positions`, {
    method: 'POST', headers: { Cookie: userCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 1, positionValue: 5, confirmationId: 'after-reset' })
  });
  try {
    const early = await Promise.race([purchase.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 100))]);
    assert.equal(early, false);
  } finally {
    releaseReset();
  }
  assert.equal((await resetting).status, 200);
  const purchaseResponse = await purchase;
  assert.equal(purchaseResponse.status, 201);
  assert.equal((await purchaseResponse.json()).positionPurchases[0].confirmationId, 'after-reset');
  assert.equal(rows.find((row) => row.email === userEmail).user_data.state.positionPurchases[0].confirmationId, 'after-reset');
});

test('ADM redefine a senha de um usuário com hash seguro e a nova senha funciona no login', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-reset-'));
  const usersFilePath = path.join(directory, 'users.json');
  await fs.writeFile(usersFilePath, JSON.stringify({ users: makeUsers() }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = await login(url, adminEmail);
  const userCookie = await login(url, userEmail);
  const reset = (cookie, body) => fetch(`${url}/api/admin/users/reset-password`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body)
  });
  assert.equal((await reset(userCookie, { email: userEmail, password: 'NovaSenha123' })).status, 403);
  assert.equal((await reset(adminCookie, { email: adminEmail, password: 'NovaSenha123' })).status, 403);
  assert.equal((await reset(adminCookie, { email: userEmail, password: 'curta' })).status, 400);
  assert.equal((await reset(adminCookie, { email: userEmail, password: 'NovaSenha123' })).status, 200);
  const attempt = (pass) => fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: userEmail, password: pass })
  });
  assert.equal((await attempt('NovaSenha123')).status, 200);
  assert.notEqual((await attempt(password)).status, 200);
  const stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users[userEmail];
  assert.match(stored.passwordHash, /^[0-9a-f]+:[0-9a-f]+$/);
  assert.ok(!JSON.stringify(stored).includes('NovaSenha123'));
});