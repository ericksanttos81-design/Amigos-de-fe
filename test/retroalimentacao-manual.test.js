const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomBytes, scryptSync } = require('node:crypto');
const { createServer, createInitialState } = require('../server');

test('as duas páginas abrem QR após registrar a solicitação, sem registrar duas vezes', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const start = html.indexOf("    positionPurchaseButton.addEventListener('click', async () => {");
    const end = html.indexOf("    document.querySelector('#position-countdown-close')", start);
    assert.ok(start !== -1 && end !== -1);
    let click;
    const requests = [];
    const screens = [];
    const control = { disabled: false };
    const context = {
      positionPurchaseButton: { disabled: false, addEventListener(_name, listener) { click = listener; } },
      positionQuantityChoices: [control],
      positionQuantityInput: { value: '2', disabled: false },
      selectedPositionValue: 5, depositLockActive: false, checkoutInProgress: false,
      checkoutConfirmationKey: '', checkoutConfirmationId: '',
      positionPurchaseCooldownUntil: 0, positionPurchaseCooldownStartedAt: 0,
      positionQuantityError: {}, paymentWaitFlowActive: false,
      buyDialog: { open: true }, document: { querySelector: () => control },
      updatePositionQuantity() {}, createPositionConfirmationId: () => 'confirmation',
      refresh: async () => {}, fetchPositionLocks: async () => ({}),
      openPixPaymentScreen: async (...args) => { screens.push(args); },
      startPaymentWaitFlow() { throw new Error('A contagem não deve ocultar o QR recém-aberto'); },
      request: async (route, options) => {
        requests.push({ route, body: JSON.parse(options.body) });
        return { checkout_url: '', positionPurchaseCooldownStartedAt: 100,
          positionPurchaseCooldownUntil: 200,
          paymentPlan: { amount: 10, qrCodeSrc: 'https://example.test/qr.png',
            copyPasteCode: 'pix-code', checkout_url: '' } };
      },
      window: { location: { assign() { throw new Error('QR não deve redirecionar'); } } }
    };
    vm.runInNewContext(html.slice(start, end), context);
    await click();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].route, '/api/positions');
    assert.equal(requests[0].body.requirePayment, true);
    assert.equal(screens.length, 1);
    assert.equal(screens[0][0], 2);
    assert.equal(screens[0][1].copyPasteCode, 'pix-code');
    assert.equal(context.positionQuantityError.textContent, undefined);
    const renderStart = html.indexOf('    function applyPixPaymentData(event) {');
    const renderEnd = html.indexOf('    function returnToPositionOptions()', renderStart);
    assert.ok(renderStart !== -1 && renderEnd !== -1);
    const button = {};
    const status = {};
    const qr = {};
    const renderContext = {
      currentPixPlanId: '5-1', currentCheckoutUrl: '', paymentWaitFlowActive: false,
      positionConfirmationInProgress: false, positionPurchaseAlreadyRegistered: false,
      paymentStateVerified: true, manualCycleLockActive: true, manualPixReady: false,
      stage3CheckoutLockActive: true, stage3CheckoutPending: false, stage3CheckoutRejected: false,
      positionPaymentScreen: { hidden: false }, stage3CheckoutLink: {},
      pixQrArea: { closest: () => ({}) }, pixQrImage: qr, pixQrPlaceholder: {},
      pixCopyPaste: {}, pixCopyButton: {}, pixCopyStatus: {}, positionPaymentNotice: {},
      positionConfirmationStatus: status, positionConfirmButton: button,
      document: { querySelector: () => ({}) }
    };
    const render = vm.runInNewContext(`(${html.slice(renderStart, renderEnd).trim()})`, renderContext);
    render({ detail: { planId: '5-1', qrCodeSrc: 'https://example.test/qr.png',
      copyPasteCode: 'pix-code', checkoutUrl: '' } });
    assert.equal(qr.hidden, false);
    assert.equal(renderContext.manualPixReady, true);
    assert.equal(button.disabled, false);
    assert.match(button.textContent, /enviar ao ADM/);
  }
});

test('Pix por QR permite solicitação inicial e fatura da retroalimentação', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-pix-manual-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const firstEmail = 'retro-pix@example.test';
  const buyerEmail = 'buyer-pix@example.test';
  const first = createInitialState();
  first.balance = 5;
  first.positionPurchases = [{
    id: 'initial', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1,
    balanceCredited: false, queueOrigin: 'initial', cycleApprovals: [0], cycleDepartures: [0]
  }];
  first.cycleReentries = [{
    id: 'retro', sourceType: 'purchase', sourceId: 'initial', sourcePositionIndex: 0,
    unitValue: 5, quantity: 1, approvedAt: 2, cycleApproved: false, manualRetro: false
  }];
  const timestamp = new Date().toISOString();
  await fs.writeFile(usersFilePath, JSON.stringify({
    paymentPlans: { 5: { qrCodeSrc: 'https://example.test/qr.png', copyPasteCode: 'pix-code' } },
    cashHistoryInUsers: true,
    cashPurchaseEntries: [{ id: 'funding', type: 'entrada', amount_cents: 3000,
      description: 'Teste', occurred_at: timestamp, created_at: timestamp }],
    users: {
      [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
      [firstEmail]: { email: firstEmail, name: 'Primeiro', passwordHash, state: first },
      [buyerEmail]: { email: buyerEmail, name: 'Comprador', passwordHash, state: createInitialState() }
    }
  }));
  const previousSimulationMode = process.env.AMIGOS_SIMULATION_MODE;
  delete process.env.AMIGOS_SIMULATION_MODE;
  let server;
  try {
    server = createServer({ usersFilePath, supabaseEnabled: false });
  } finally {
    if (previousSimulationMode !== undefined) process.env.AMIGOS_SIMULATION_MODE = previousSimulationMode;
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  async function login(email) {
    const response = await fetch(`${url}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  }
  const [admin, user, buyer] = await Promise.all([login(adminEmail), login(firstEmail), login(buyerEmail)]);
  const post = (cookie, route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const missing = await post(buyer, '/api/positions',
    { amount: 1, positionValue: 10, confirmationId: 'missing-pix', requirePayment: true });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).code, 'PAYMENT_NOT_CONFIGURED');
  const purchase = { amount: 1, positionValue: 5, confirmationId: 'pix-purchase', requirePayment: true };
  const purchased = await post(buyer, '/api/positions', purchase);
  assert.equal(purchased.status, 201);
  assert.deepEqual((await purchased.json()).paymentPlan, {
    amount: 5, qrCodeSrc: 'https://example.test/qr.png', copyPasteCode: 'pix-code', checkout_url: ''
  });
  assert.equal((await post(buyer, '/api/positions', purchase)).status, 200);
  const stateBefore = await (await fetch(`${url}/api/state`, { headers: { Cookie: buyer } })).json();
  assert.equal(stateBefore.balance, 0);
  assert.equal(stateBefore.positionPurchases.find((item) => item.id === 'pix-purchase').status, 'pendente');
  for (const route of [
    `/api/positions/${stateBefore.positions[0].id}/return`,
    '/api/continue',
    '/api/reset',
    '/api/withdrawals'
  ]) {
    const response = await post(buyer, route, {});
    assert.equal(response.status, 403, route);
    assert.equal((await response.json()).code, 'SIMULATION_DISABLED');
  }
  const adminWithdrawal = await post(admin, '/api/admin/withdrawals/decision', {});
  assert.equal(adminWithdrawal.status, 400);
  assert.equal((await adminWithdrawal.json()).code, 'INVALID_WITHDRAWAL_DECISION');
  const stateAfter = await (await fetch(`${url}/api/state`, { headers: { Cookie: buyer } })).json();
  assert.equal(stateAfter.balance, stateBefore.balance);
  assert.deepEqual(stateAfter.positions, stateBefore.positions);
  const overview = await (await fetch(`${url}/api/admin/overview`, { headers: { Cookie: admin } })).json();
  assert.equal(overview.users.find((item) => item.email === buyerEmail).purchases
    .find((item) => item.id === 'pix-purchase').status, 'pendente');
  assert.equal((await post(admin, '/api/admin/cycle-stage3/approve',
    { email: firstEmail, entryId: 'retro', approvedAt: 2 })).status, 200);
  const promotedRetro = await (await fetch(`${url}/api/state`, { headers: { Cookie: user } })).json();
  assert.equal(promotedRetro.cycleReentries[0].manualRetro, true);
  const locked = await (await fetch(`${url}/api/state`, { headers: { Cookie: user } })).json();
  assert.equal(locked.depositLock.active, true);
  const declaration = await post(user, '/api/positions', {
    amount: 1, positionValue: 5, confirmationId: 'pix-invoice', unlockDeclaration: true
  });
  assert.equal(declaration.status, 201);
  assert.equal((await post(admin, '/api/admin/purchases/pix-invoice/status', { status: 'rejeitado' })).status, 200);
  assert.equal((await (await fetch(`${url}/api/state`, { headers: { Cookie: user } })).json()).depositLock.active, true);
  assert.equal((await post(user, '/api/positions', {
    amount: 1, positionValue: 5, confirmationId: 'pix-invoice-retry', unlockDeclaration: true
  })).status, 201);
  assert.equal((await post(admin, '/api/admin/purchases/pix-invoice-retry/status', { status: 'aprovado' })).status, 200);
  assert.equal((await (await fetch(`${url}/api/state`, { headers: { Cookie: user } })).json()).depositLock.active, false);
});

test('configuração antiga de R$ 10 não processa sozinha e permite aprovação manual', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-ten-manual-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const users = {
    [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() }
  };
  for (let index = 0; index < 3; index += 1) {
    const email = `ten-${index}@example.test`;
    const state = createInitialState();
    state.positionPurchases = [{
      id: `ten-${index}`, unitValue: 10, quantity: 1, status: 'aprovado',
      approvedAt: index + 1, balanceCredited: false
    }];
    users[email] = { email, name: `Pessoa ${index}`, passwordHash, state };
  }
  const timestamp = new Date().toISOString();
  await fs.writeFile(usersFilePath, JSON.stringify({
    users, cashTen: { enabled: true, startIndex: 0 },
    cashPurchaseEntries: [{ id: 'funding', type: 'entrada', amount_cents: 3000, cycleUnitValue: 10,
      description: 'Teste', occurred_at: timestamp, created_at: timestamp }]
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  let cash;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    cash = await (await fetch(`${url}/api/admin/cash`, { headers: { Cookie: cookie } })).json();
    if (cash.automaticTenStatus === 'Fila de R$ 10 em modo manual.') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(cash.automaticTenStatus, 'Fila de R$ 10 em modo manual.');
  assert.equal(cash.tenExitsCents, '0');
  const approval = await fetch(`${url}/api/admin/cycle-repurchases/approve`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ten-0@example.test', sourceType: 'purchase',
      sourceId: 'ten-0', positionIndex: 0, approvedAt: 1 })
  });
  assert.equal(approval.status, 200, await approval.clone().text());
  const stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(stored.users['ten-0@example.test'].state.balance, 10);
  assert.equal(stored.users['ten-0@example.test'].state.cycleReentries.length, 1);
});

for (const quantity of [1, 2, 3]) {
  test(`aprovação manual de ${quantity} posição(ões) protege a reserva e não encadeia`, async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-retro-manual-'));
    const usersFilePath = path.join(directory, 'users.json');
    const password = 'senha-segura-1';
    const salt = randomBytes(16);
    const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
    const adminEmail = 'ericksanttos81@gmail.com';
    const firstEmail = 'first@example.test';
    const secondEmail = 'second@example.test';
    const first = createInitialState();
    const second = createInitialState();
    first.positionPurchases = [{
      id: 'first', unitValue: 5, quantity, status: 'aprovado', approvedAt: 1,
      balanceCredited: false, consolidatedQueue: true, queueOrigin: 'initial'
    }, { id: 'ten', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 5, balanceCredited: false }];
    second.positionPurchases = [{
      id: 'second', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 2,
      balanceCredited: false, queueOrigin: 'initial'
    }, {
      id: 'legacy', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 3,
      balanceCredited: false, queueOrigin: 'initial'
    }];
    second.cycleReentries = [
      { id: 'old-retro', sourceType: 'purchase', sourceId: 'old-source',
        sourcePositionIndex: 0, unitValue: 5, quantity: 1, approvedAt: 4, cycleApproved: false },
      { id: 'ten-waiting', sourceType: 'purchase', sourceId: 'ten-source',
        sourcePositionIndex: 0, unitValue: 10, approvedAt: 6, cycleApproved: false },
      { id: 'ten-completed', sourceType: 'purchase', sourceId: 'ten-old-source',
        sourcePositionIndex: 0, unitValue: 10, quantity: 2, approvedAt: 7, cycleApproved: false, stage3Approved: true },
      { id: 'ten-removed', sourceType: 'purchase', sourceId: 'ten-removed-source',
        sourcePositionIndex: 0, unitValue: 10, quantity: 1, approvedAt: 8, cycleApproved: false }
    ];
    second.cycleDeletions = [
      { sourceType: 'reentry', sourceId: 'ten-removed', positionIndex: 0, approvedAt: 8 }
    ];
    const timestamp = new Date().toISOString();
    await fs.writeFile(usersFilePath, JSON.stringify({
      cashHistoryInUsers: true,
      cashTen: { enabled: false, startIndex: 0 },
      paymentPlans: { [5 * quantity]: { checkout_url: `https://example.test/checkout-${quantity}` } },
      cashPurchaseEntries: [{
        id: 'ten-funding', type: 'entrada', amount_cents: 1000, cycleUnitValue: 10,
        description: 'Teste dez', occurred_at: timestamp, created_at: timestamp
      }, {
        id: 'funding', type: 'entrada', amount_cents: quantity * 1000 - 1,
        description: 'Teste', occurred_at: timestamp, created_at: timestamp
      }],
      users: {
        [adminEmail]: { email: adminEmail, name: 'ADM', role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
        [firstEmail]: { email: firstEmail, name: 'Primeiro', passwordHash, state: first },
        [secondEmail]: { email: secondEmail, name: 'Segundo', passwordHash, state: second }
      }
    }));
    let server = createServer({ usersFilePath, supabaseEnabled: false });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await fs.rm(directory, { recursive: true, force: true });
    });
    let url = `http://127.0.0.1:${server.address().port}`;
    async function login(email) {
      const response = await fetch(`${url}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';', 1)[0];
    }
    const admin = await login(adminEmail);
    let user = await login(firstEmail);
    async function post(endpoint, body) {
      return fetch(`${url}${endpoint}`, {
        method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    async function queues() {
      const response = await fetch(`${url}/api/queues`, { headers: { Cookie: user } });
      assert.equal(response.status, 200);
      return response.json();
    }
    const initialRequest = { email: firstEmail, purchaseId: 'first', positionIndex: 0, approvedAt: 1 };
    const secondRequest = { email: secondEmail, purchaseId: 'second', positionIndex: 0, approvedAt: 2 };
    assert.equal((await post('/api/admin/cycle-positions/approve', secondRequest)).status, 409);
    assert.equal((await post('/api/admin/cycle-positions/approve',
      { email: secondEmail, purchaseId: 'legacy', positionIndex: 0, approvedAt: 3 })).status, 409);
    assert.equal((await post('/api/admin/cycle-stage3/approve',
      { email: secondEmail, entryId: 'old-retro', approvedAt: 4 })).status, 409);
    assert.equal((await post('/api/admin/cycle-positions/approve', initialRequest)).status, 409);
    assert.equal((await post('/api/admin/cash', {
      type: 'entrada', amount: '0.01', description: 'Teste', occurredAt: timestamp
    })).status, 201);
    const approvals = await Promise.all([
      post('/api/admin/cycle-positions/approve', initialRequest),
      post('/api/admin/cycle-positions/approve', initialRequest)
    ]);
    assert.deepEqual(approvals.map((response) => response.status), [200, 200]);
    const results = await Promise.all(approvals.map((response) => response.json()));
    assert.deepEqual(results.map((result) => result.duplicate).sort(), [false, true]);
    let data = await queues();
    assert.deepEqual(data[5].map((entry) => [entry.name, entry.position]),
      [['Segundo', 1], ['Segundo', 2], ['Segundo', 3]]);
    assert.equal(data[10].length, 2);
    assert.deepEqual(data.retro10History, []);
    assert.deepEqual(data.retro5.map((entry) => [entry.name, entry.position, entry.purchasedPositions]),
      [['Primeiro', 1, quantity]]);
    assert.equal(data.retro5History.length, 1);
    assert.equal(data.retro5History[0].status, 'aguardando');
    assert.equal(data.retro5History[0].position, 1);
    assert.equal(data.retro5History[0].purchasedPositions, quantity);
    const secondUser = await login(secondEmail);
    const secondQueues = await fetch(`${url}/api/queues`, { headers: { Cookie: secondUser } });
    const secondData = await secondQueues.json();
    assert.deepEqual(secondData.retro5History, []);
    assert.deepEqual(secondData.retro10History, [
      { approvedAt: 6, purchasedPositions: 1, position: 2, status: 'aguardando' },
      { approvedAt: 7, purchasedPositions: 2, position: null, status: 'concluida' },
      { approvedAt: 8, purchasedPositions: 1, position: null, status: 'removida' }
    ]);
    let stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
    const retro = stored.users[firstEmail].state.cycleReentries[0];
    assert.equal(stored.users[firstEmail].state.balance, 5 * quantity);
    const cashOut = await post('/api/admin/cash', {
      type: 'saida', amount: '0.01', description: 'Teste', occurredAt: timestamp
    });
    assert.equal(cashOut.status, 409);
    const retroRequest = { email: firstEmail, entryId: retro.id, approvedAt: retro.approvedAt };
    assert.equal((await post('/api/admin/users/delete', { email: firstEmail })).status, 409);
    assert.equal((await post('/api/admin/cash/adjustment', {
      cycle: 'ten', type: 'saida', amount: '10', description: 'Teste dez'
    })).status, 201);
    assert.equal((await post('/api/admin/cycle-stage3/approve', retroRequest)).status, 409);
    assert.equal((await post('/api/admin/cash', {
      type: 'entrada', amount: String(quantity * 5), description: 'Teste', occurredAt: timestamp
    })).status, 201);
    const retroResults = await Promise.all([
      post('/api/admin/cycle-stage3/approve', retroRequest),
      post('/api/admin/cycle-stage3/approve', retroRequest)
    ]);
    assert.deepEqual(retroResults.map((response) => response.status), [200, 200]);
    const completed = await Promise.all(retroResults.map((response) => response.json()));
    assert.deepEqual(completed.map((result) => result.duplicate).sort(), [false, true]);
    stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
    assert.equal(stored.users[firstEmail].state.balance, 15 * quantity);
    assert.equal(stored.users[firstEmail].state.cycleReentries.length, 1);
    assert.equal(stored.users[firstEmail].state.cycleReentries[0].stage3Approved, true);
    assert.equal(stored.cashPurchaseEntries.reduce((sum, entry) =>
      sum + (entry.type === 'entrada' ? entry.amount_cents : -entry.amount_cents), 0), 0);
    const stateResponse = await fetch(`${url}/api/state`, { headers: { Cookie: user } });
    const locked = await stateResponse.json();
    assert.equal(locked.depositLock.active, true);
    assert.equal(locked.depositLock.stage3Checkout, true);
    assert.equal(locked.depositLock.amount, quantity * 5);
    assert.equal(locked.manualCycleBlock.sourceId, retro.id);
    assert.equal((await fetch(`${url}/api/queues`, { headers: { Cookie: user } })).status, 423);
    const declare = (id) => fetch(`${url}/api/positions`, {
      method: 'POST', headers: { Cookie: user, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: quantity, positionValue: 5, confirmationId: id,
        requireCheckout: true, unlockDeclaration: true })
    });
    assert.equal((await declare('declaration-1')).status, 201);
    assert.equal((await declare('declaration-duplicate')).status, 200);
    const invoiceOverview = await fetch(`${url}/api/admin/overview`, { headers: { Cookie: admin } });
    assert.equal(invoiceOverview.status, 200);
    const invoice = (await invoiceOverview.json()).users
      .find((entry) => entry.email === firstEmail).purchases
      .find((purchase) => purchase.id === 'declaration-1');
    assert.equal(invoice.cycleUnlockInvoice, true);
    if (quantity === 2) {
      assert.equal((await post('/api/admin/purchases/declaration-1/status', { status: 'rejeitado' })).status, 200);
      assert.equal((await declare('declaration-1')).status, 409);
      assert.equal((await declare('declaration-2')).status, 201);
    }
    const finalDeclaration = quantity === 2 ? 'declaration-2' : 'declaration-1';
    const decisions = await Promise.all([
      post(`/api/admin/purchases/${finalDeclaration}/status`, { status: 'aprovado' }),
      post(`/api/admin/purchases/${finalDeclaration}/status`, { status: 'aprovado' })
    ]);
    assert.deepEqual(decisions.map((response) => response.status), [200, 200]);
    const unlockedResponse = await fetch(`${url}/api/state`, { headers: { Cookie: user } });
    const unlocked = await unlockedResponse.json();
    assert.equal(unlocked.depositLock.active, false);
    assert.equal(unlocked.balance, 15 * quantity);
    const restartedPurchase = unlocked.positionPurchases.find((purchase) => purchase.id === finalDeclaration);
    assert.equal(restartedPurchase.cycleRestartQueue, true);
    assert.equal(restartedPurchase.cycleRestartQuantity, quantity);
    assert.equal(restartedPurchase.paymentQuantity, quantity);
    assert.equal(restartedPurchase.quantity, 1);
    data = await queues();
    assert.deepEqual(data[5].filter((entry) => entry.isMine)
      .map((entry) => [entry.position, entry.purchasedPositions]), [[4, quantity]]);
    if (quantity === 2) {
      assert.equal(unlocked.positionPurchases.find((purchase) => purchase.id === 'declaration-1').status, 'rejeitado');
    }
    assert.equal((await post('/api/admin/cycle-stage3/approve', retroRequest)).status, 200);
    const duplicateResponse = await fetch(`${url}/api/state`, { headers: { Cookie: user } });
    assert.equal((await duplicateResponse.json()).depositLock.active, false);
    data = await queues();
    assert.deepEqual(data.retro5, []);
    assert.equal(data.retro5History.length, 1);
    assert.equal(data.retro5History[0].status, 'concluida');
    assert.equal(data.retro5History[0].position, null);
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = createServer({ usersFilePath, supabaseEnabled: false });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}`;
    user = await login(firstEmail);
    data = await queues();
    assert.deepEqual(data.retro5, []);
    assert.equal(data.retro5History.length, 1);
    assert.equal(data.retro5History[0].status, 'concluida');
    assert.equal(data.retro5History[0].purchasedPositions, quantity);
    assert.deepEqual(data[5].map((entry) => entry.position), [1, 2, 3, 4]);
    assert.equal(data[10].length, 2);
    const secondAfterRestart = await login(secondEmail);
    const restored = await (await fetch(`${url}/api/queues`, { headers: { Cookie: secondAfterRestart } })).json();
    assert.deepEqual(restored.retro10History, secondData.retro10History);
  });
}

test('retroalimentação exige topo, checkout e ausência de bloqueio anterior', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-retro-order-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const makeState = (id, approvedAt, blocked) => {
    const state = createInitialState();
    state.balance = 5;
    state.needsNextCycle = blocked;
    state.positionPurchases = [{
      id, unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: approvedAt - 1,
      balanceCredited: false, queueOrigin: 'initial', cycleApprovals: [0], cycleDepartures: [0]
    }];
    state.cycleReentries = [{
      id: `retro-${id}`, sourceType: 'purchase', sourceId: id, sourcePositionIndex: 0,
      unitValue: 5, quantity: 1, approvedAt, cycleApproved: false, manualRetro: true
    }];
    return state;
  };
  const firstEmail = 'first-order@example.test';
  const secondEmail = 'second-order@example.test';
  const now = new Date().toISOString();
  await fs.writeFile(usersFilePath, JSON.stringify({
    cashHistoryInUsers: true, cashTen: { enabled: false, startIndex: 0 },
    cashPurchaseEntries: [{ id: 'funding', type: 'entrada', amount_cents: 2500,
      description: 'Teste', occurred_at: now, created_at: now }],
    users: {
      [adminEmail]: { email: adminEmail, role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
      [firstEmail]: { email: firstEmail, name: 'Primeiro', passwordHash, state: makeState('first', 10, false) },
      [secondEmail]: { email: secondEmail, name: 'Segundo', passwordHash, state: makeState('second', 20, true) }
    }
  }));
  const server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: adminEmail, password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const post = (route, body) => fetch(`${url}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const first = { email: firstEmail, entryId: 'retro-first', approvedAt: 10 };
  const second = { email: secondEmail, entryId: 'retro-second', approvedAt: 20 };
  let response = await post('/api/admin/cycle-stage3/approve', second);
  assert.equal((await response.json()).code, 'CYCLE_NOT_FIRST');
  response = await post('/api/admin/cycle-stage3/approve', first);
  assert.equal((await response.json()).code, 'CHECKOUT_NOT_CONFIGURED');
  response = await post('/api/admin/payment-plans', { checkoutPlans: {
    '5-1': 'https://example.test/checkout', '5-2': '', '5-3': '',
    '10-1': '', '10-2': '', '10-3': ''
  } });
  assert.equal(response.status, 200);
  assert.equal((await post('/api/admin/cycle-stage3/approve', first)).status, 200);
  response = await post('/api/admin/cycle-stage3/approve', second);
  assert.equal((await response.json()).code, 'CYCLE_BLOCK_ACTIVE');
  const stored = JSON.parse(await fs.readFile(usersFilePath, 'utf8'));
  assert.equal(stored.users[firstEmail].state.balance, 15);
  assert.equal(stored.users[secondEmail].state.balance, 5);
  assert.equal(stored.users[secondEmail].state.cycleReentries[0].stage3Approved, undefined);
});

test('Supabase exige migração do checkout e confirma o bloqueio retornado', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-retro-supabase-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const ownerEmail = 'supabase@example.test';
  const state = createInitialState();
  state.balance = 10;
  state.positionPurchases = [{
    id: 'initial', unitValue: 5, quantity: 2, status: 'aprovado', approvedAt: 1,
    balanceCredited: false, consolidatedQueue: true, queueOrigin: 'initial',
    cycleApprovals: [0], cycleDepartures: [0]
  }];
  state.cycleReentries = [{
    id: 'retro', sourceType: 'purchase', sourceId: 'initial', sourcePositionIndex: 0,
    unitValue: 5, quantity: 2, approvedAt: 2, cycleApproved: false, manualRetro: true
  }];
  const users = {
    [adminEmail]: { email: adminEmail, name: 'ADM', role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
    [ownerEmail]: { email: ownerEmail, name: 'Teste', passwordHash, state }
  };
  const rows = Object.entries(users).map(([email, user]) => ({
    email, name: user.name, cpf: null, pix_key: null, user_data: user
  }));
  await fs.writeFile(usersFilePath, JSON.stringify({ users }));
  let migrationReady = false;
  let approvals = 0;
  const reply = (value) => new Response(JSON.stringify(value), { status: 200 });
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const resource = url.pathname.split('/').pop();
    if (resource === 'amigos_usuarios' && options.method === 'GET') return reply(rows);
    if (resource === 'amigos_pix_config' && options.method === 'GET') {
      return reply(url.searchParams.get('setting_name') === 'eq.payment_plans'
        ? [{ setting_value: { 10: { checkout_url: 'https://example.test/checkout' } } }] : []);
    }
    if (resource === 'amigos_caixa_configuracao') return reply([{ automatico: false }]);
    if (resource === 'amigos_caixa_resumo') return reply({ totalEntriesCents: '3000', totalExitsCents: '0' });
    if (resource === 'amigos_regra_retro_manual') return reply(true);
    if (resource === 'amigos_regra_retro_checkout_manual') return reply(migrationReady);
    if (resource === 'amigos_aprovar_retro_manual') {
      approvals += 1;
      const updated = structuredClone(state);
      updated.balance = 30;
      updated.cycleReentries[0].stage3Approved = true;
      updated.manualCycleBlock = {
        active: true, id: 'stage3:test', sourceType: 'reentry', sourceId: 'retro',
        positionIndex: 0, approvedAt: 2, unitValue: 5, quantity: 2, amount: 10
      };
      return reply({ duplicate: false, state: updated });
    }
    if (options.method === 'GET') return reply([]);
    throw new Error(`Chamada Supabase inesperada: ${resource} ${options.method}`);
  };
  const server = createServer({
    usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: adminEmail, password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const approve = () => fetch(`${url}/api/admin/cycle-stage3/approve`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ownerEmail, entryId: 'retro', approvedAt: 2 })
  });
  const missingMigration = await approve();
  assert.equal(missingMigration.status, 503);
  assert.equal((await missingMigration.json()).code, 'MANUAL_QUEUE_MIGRATION_REQUIRED');
  assert.equal(approvals, 0);
  migrationReady = true;
  const response = await approve();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).balance, 30);
  assert.equal(approvals, 1);
});
