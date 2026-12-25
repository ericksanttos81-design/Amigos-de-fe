const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomBytes, scryptSync } = require('node:crypto');
const { createServer, createInitialState } = require('../server');

test('fila inicial inclui compras confirmadas e não processa recompras automaticamente', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-fila-manual-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-1';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const userEmail = 'fila@example.com';
  const quantityUserEmail = 'quantidade@example.com';
  const state = createInitialState();
  state.positionPurchases = [
    { id: 'reviewed', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 1, balanceCredited: false, queueOrigin: 'initial' },
    { id: 'ambiguous', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 2, balanceCredited: false, everApproved: true },
    { id: 'cycle', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 3, balanceCredited: false, queueOrigin: 'cycle' },
    { id: 'ten', unitValue: 10, quantity: 1, status: 'aprovado', approvedAt: 4, balanceCredited: false },
    { id: 'unclassified', unitValue: 5, quantity: 1, status: 'aprovado', approvedAt: 8, balanceCredited: false },
    { id: 'new', unitValue: 5, quantity: 2, status: 'pendente', queueOrigin: 'initial' },
    { id: 'old-pending', unitValue: 5, quantity: 1, status: 'pendente' },
    { id: 'denied', unitValue: 5, quantity: 1, status: 'pendente', queueOrigin: 'initial' }
  ];
  state.cycleReentries = [
    { id: 'reentry', sourceType: 'purchase', sourceId: 'reviewed', sourcePositionIndex: 0,
      unitValue: 5, approvedAt: 5, cycleApproved: false },
    { id: 'completed', sourceType: 'purchase', sourceId: 'old-completed', sourcePositionIndex: 0,
      unitValue: 5, approvedAt: 6, cycleApproved: false, stage3Approved: true },
    { id: 'removed', sourceType: 'purchase', sourceId: 'old-removed', sourcePositionIndex: 0,
      unitValue: 5, approvedAt: 7, cycleApproved: false }
  ];
  state.cycleDeletions = [{ sourceType: 'reentry', sourceId: 'removed', positionIndex: 0, approvedAt: 7 }];
  await fs.writeFile(usersFilePath, JSON.stringify({
    cashAutomaticEnabled: true,
    users: {
      [adminEmail]: { email: adminEmail, name: 'ADM', role: 'admin', adminAccessProvisioned: true, passwordHash, state: createInitialState() },
      [userEmail]: { email: userEmail, name: 'Pessoa', passwordHash, state },
      [quantityUserEmail]: { email: quantityUserEmail, name: 'Quantidade', passwordHash, state: createInitialState() }
    }
  }));
  let server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  await t.test('abas aparecem ao abrir Filas e Etapa 1 não mistura recompras', async () => {
    for (const file of ['index.html', path.join('public', 'index.html')]) {
      const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
      const tabsAt = html.indexOf('<div class="queue-tabs"');
      assert.ok(tabsAt > html.indexOf('<dialog id="queue-dialog"'));
      assert.ok(tabsAt < html.indexOf('<div id="queue-selection-view">'));
      assert.match(html, /id="queue-retro-view"[^>]*hidden/);

      const tabs = ['purchase', 'reentry'].map((queueTab) => ({
        dataset: { queueTab }, setAttribute(name, value) { this[name] = value; },
        addEventListener(name, callback) { this.click = callback; }
      }));
      const option = { selected: false, getAttribute: () => String(option.selected) };
      const selection = {};
      const details = {};
      const retro = {};
      const title = {};
      const back = {};
      const status = {};
      const header = { classList: { toggle() {} } };
      const handlerStart = html.indexOf("    document.querySelectorAll('[data-queue-tab]').forEach((tab) => {",
        html.indexOf("queueDialog.addEventListener('close', showQueueSelection)"));
      const handlerEnd = html.indexOf("    window.addEventListener('pageshow'", handlerStart);
      assert.ok(handlerStart !== -1 && handlerEnd !== -1);
      const context = {
        document: { querySelectorAll: () => tabs }, queueTab: 'purchase', queueOptionButtons: [option],
        queueRetroView: retro, queueSelectionView: selection, queueDetailsView: details,
        queueTitle: title, queueBackButton: back, queueSelectionStatus: status,
        queueHeader: header, loadedQueue: null
      };
      vm.runInNewContext(html.slice(handlerStart, handlerEnd), context);
      tabs[1].click();
      assert.equal(retro.hidden, true);
      assert.equal(selection.hidden, false);
      assert.equal(details.hidden, true);
      option.selected = true;
      tabs[0].click();
      assert.equal(retro.hidden, true);
      assert.equal(details.hidden, false);

      class Element {
        constructor() { this.children = []; this.attributes = {}; this.listeners = {}; this._text = ''; }
        get textContent() { return this._text + this.children.map((child) => typeof child === 'string' ? child : child.textContent).join(''); }
        set textContent(value) { this._text = value; this.children = []; }
        append(...children) { this.children.push(...children); }
        replaceChildren(fragment) { this._text = ''; this.children = fragment ? fragment.children : []; }
        closest() { return this.wrapper; }
        setAttribute(name, value) { this.attributes[name] = value; }
        addEventListener(name, callback) { this.listeners[name] = callback; }
      }
      const body = new Element();
      body.wrapper = new Element();
      const empty = new Element();
      const doc = { createElement: () => new Element(), createDocumentFragment: () => new Element(), querySelector: () => empty };
      const historySection = new Element();
      const historyList = new Element();
      const legacySection = new Element();
      const legacyList = new Element();
      const legacyStart = html.indexOf('    function renderLegacyQueue(entries, amount) {');
      const historyStart = html.indexOf('    function renderQueueHistory(history, amount) {');
      const historyEnd = html.indexOf('    async function fetchPositionLocks()', historyStart);
      assert.ok(legacyStart !== -1 && historyStart !== -1 && historyEnd !== -1);
      const legacyContext = {
        queueTab: 'purchase', onlyMyQueueEntries: false, loadedQueue: null,
        document: {
          querySelector: (selector) => selector === '#queue-legacy' ? legacySection : legacyList,
          createElement: () => new Element()
        }
      };
      const renderLegacy = vm.runInNewContext(`(${html.slice(legacyStart, historyStart).trim()})`, legacyContext);
      const legacyEntries = [
        { position: 2, name: 'Pessoa', isMine: true, entryType: 'purchase' },
        { position: 4, name: 'Outra', isMine: false, entryType: 'reentry' }
      ];
      const activeStart = html.indexOf('    function getActiveQueueEntries(entries, amount) {');
      const summaryStart = html.indexOf('    function renderQueueSummary', activeStart);
      const tabEntriesStart = html.indexOf('    function getQueueTabEntries(entries, amount, tab = queueTab) {');
      const queueListStart = html.indexOf('    function renderQueueList(entries, amount) {');
      const legacyRenderStart = html.indexOf('    function renderLegacyQueue(entries, amount) {', queueListStart);
      assert.ok(activeStart !== -1 && summaryStart !== -1 && tabEntriesStart !== -1 && queueListStart !== -1 && legacyRenderStart !== -1);
      const queueContext = {
        queueTab: 'purchase', onlyMyQueueEntries: false,
        document: { querySelector: () => body, createElement: () => new Element() }
      };
      queueContext.getActiveQueueEntries = vm.runInNewContext(
        `(${html.slice(activeStart, summaryStart).trim()})`, queueContext);
      queueContext.getQueueTabEntries = vm.runInNewContext(
        `(${html.slice(tabEntriesStart, queueListStart).trim()})`, queueContext);
      const renderQueue = vm.runInNewContext(`(${html.slice(queueListStart, legacyRenderStart).trim()})`, queueContext);
      const queueEntries = [
        { position: 5, name: 'Initial A', entryType: 'purchase', blocked: false },
        { position: 2, name: 'Pessoa bloqueada', entryType: 'purchase', blocked: true },
        { position: 8, name: 'Initial B', entryType: 'purchase', blocked: false },
        { position: 1, name: 'Retro normal', entryType: 'reentry', blocked: false }
      ];
      legacyContext.loadedQueue = { amount: 5, entries: queueEntries };
      legacyContext.getQueueTabEntries = (entries, amount) => entries.filter((entry) =>
        legacyContext.queueTab === 'reentry'
          ? entry.entryType === 'reentry' || (amount === 5 && entry.blocked === true)
          : entry.entryType !== 'reentry' && !(amount === 5 && entry.blocked === true));
      renderQueue(queueEntries, 5);
      assert.deepEqual(body.children[0].children.map((entry) => entry.textContent.match(/^\d+º/)[0]), ['1º', '2º']);
      assert.match(body.textContent, /1º — Initial A/);
      assert.match(body.textContent, /2º — Initial B/);
      queueContext.queueTab = 'reentry';
      renderQueue(queueEntries, 5);
      assert.match(body.textContent, /1º — Retro normal/);
      assert.match(body.textContent, /2º — Pessoa bloqueada/);
      renderLegacy(legacyEntries, 5);
      assert.equal(legacySection.hidden, false);
      assert.match(legacyList.textContent, /3º — Pessoa \(você\)/);
      legacyContext.queueTab = 'reentry';
      renderLegacy(legacyEntries, 5);
      assert.match(legacyList.textContent, /3º — Outra/);
      legacyContext.onlyMyQueueEntries = true;
      renderLegacy(legacyEntries, 5);
      assert.match(legacyList.textContent, /Você não possui posições anteriores/);
      renderLegacy([], 10);
      assert.equal(legacySection.hidden, true);
      const historyContext = {
        queueTab: 'reentry',
        document: {
          querySelector: (selector) => selector === '#queue-retro-history' ? historySection : historyList,
          createElement: () => new Element()
        }
      };
      const renderHistory = vm.runInNewContext(`(${html.slice(historyStart, historyEnd).trim()})`, historyContext);
      renderHistory([{ approvedAt: 1, purchasedPositions: 2, position: 1, status: 'aguardando' }], 5);
      assert.equal(historySection.hidden, false);
      assert.match(historyList.textContent, /1º na fila — 2 posições/);
      renderHistory([{ approvedAt: 2, purchasedPositions: 1, position: null, status: 'concluida' }], 5);
      assert.match(historyList.textContent, /Concluída — 1 posição/);
      renderHistory([{ approvedAt: 3, purchasedPositions: 2, position: 2, status: 'aguardando' }], 10);
      assert.equal(historySection.hidden, false);
      assert.match(historyList.textContent, /2º na fila — 2 posições/);
      renderHistory([{ approvedAt: 4, purchasedPositions: 1, position: 4, status: 'aguardando', legacy: true }], 5);
      assert.match(historyList.textContent, /4º na fila geral — 1 posição — registro anterior ou de outro fluxo/);
      historyContext.queueTab = 'purchase';
      renderHistory([], 5);
      assert.equal(historySection.hidden, true);
      const loadStart = html.indexOf('    async function loadQueue(amount, { silent = false } = {}) {');
      const loadEnd = html.indexOf('    async function submitAuth(', loadStart);
      assert.ok(loadStart !== -1 && loadEnd !== -1);
      const retro10History = [{ approvedAt: 3, purchasedPositions: 2, position: 2, status: 'aguardando' }];
      let queueResponse = { 10: [], retro10History };
      let renderedHistory;
      let renderedLegacy;
      let renderedEntries;
      const loadContext = {
        queueRequestVersion: 0, queueRequestInProgress: false, loadedQueue: null,
        document: { querySelector: () => ({}) },
        request: async () => queueResponse,
        renderQueueSummary() {},
        renderQueueList(entries) { renderedEntries = entries; },
        renderLegacyQueue(entries, amount) { renderedLegacy = { entries, amount }; },
        renderQueueHistory(history, amount) { renderedHistory = { history, amount }; }
      };
      const loadQueue = vm.runInNewContext(`(${html.slice(loadStart, loadEnd).trim()})`, loadContext);
      await loadQueue(10);
      assert.equal(renderedHistory.history, retro10History);
      assert.equal(renderedHistory.amount, 10);
      assert.equal(loadContext.loadedQueue.history, retro10History);
      const blockedLegacyEntry = {
        position: 5, name: 'Bloqueada antiga', isMine: false, entryType: 'purchase', blocked: true
      };
      const allLegacyEntries = [...legacyEntries, blockedLegacyEntry];
      queueResponse = {
        5: [{ position: 3, name: 'Bloqueada inicial', entryType: 'purchase', blocked: true }],
        retro5: [], legacy5: allLegacyEntries, retro5History: [],
        legacy5History: [{ approvedAt: 4, purchasedPositions: 1, position: 4, status: 'aguardando' }]
      };
      await loadQueue(5);
      assert.equal(renderedLegacy.entries, allLegacyEntries);
      assert.equal(renderedLegacy.amount, 5);
      assert.ok(renderedEntries.includes(blockedLegacyEntry));
      assert.equal(renderedHistory.history[0].legacy, true);
      const helperStart = html.indexOf('    function getCycleReceiverKey(email, entry, amount) {');
      const renderStart = html.indexOf('    function renderAdminCycles(overview, selectedCycle) {');
      const renderEnd = html.indexOf('    async function loadAdminCycles()', renderStart);
      const actions = [];
      const render = vm.runInNewContext(`(() => { ${html.slice(helperStart, renderStart)} return (${html.slice(renderStart, renderEnd).trim()}); })()`, {
        document: doc, adminCyclesBody: body, adminCyclesSaving: false,
        getQueueTabEntries: queueContext.getQueueTabEntries,
        approveCyclePurchase(...args) { actions.push(args); }, toggleCycleBlock() {}, deleteCyclePosition() {}
      });
      const initial = {
        email: 'person@example.com', position: 2, entryType: 'purchase', purchaseId: 'purchase',
        initialQueuePurchase: true, purchasedPositions: 1, purchasePositionIndex: 0,
        cycleApproved: false, repurchaseApproved: true, approvedAt: 2
      };
      const reentry = {
        email: 'person@example.com', position: 1, entryType: 'reentry', purchaseId: 'reentry',
        purchasedPositions: 1, purchasePositionIndex: 0, cycleApproved: false, repurchaseApproved: false,
        approvedAt: 1, sourceType: 'purchase', sourceId: 'purchase', sourcePositionIndex: 0, stage3Approved: false
      };
      const overview = {
        users: [{ email: 'person@example.com', name: 'Pessoa' }],
        queueList: { 5: [reentry, initial], 10: [] },
        cycleQueueList: { 5: [reentry, initial], 10: [] }
      };
      render(overview, 5);
      const stage1 = body.children[0].children[1];
      assert.equal(stage1.children.length, 1);
      assert.match(stage1.textContent, /^Fila 1 /);
      assert.equal(stage1.children[0].children[1].textContent, 'Aprovar');
      initial.consolidatedQueue = true;
      initial.repurchaseReady = true;
      render(overview, 5);
      assert.equal(body.children[0].children[1].children[0].children[1].textContent, 'Aprovar');
      assert.equal(body.children[0].children[1].children[0].children[1].disabled, false);
      reentry.legacyRetroEligible = true;
      render(overview, 5);
      const legacyRetroButton = body.children[0].children[2].children[0].children[1];
      assert.equal(legacyRetroButton.textContent, 'Aprovar');
      legacyRetroButton.listeners.click();
      assert.equal(actions[0][0], 'reentry');
      reentry.manualRetro = true;
      render(overview, 5);
      const retroButton = body.children[0].children[2].children[0].children[1];
      assert.equal(retroButton.textContent, 'Aprovar');
      retroButton.listeners.click();
      assert.equal(actions[0][0], 'reentry');
      assert.equal(actions[0][2], 'stage3');

      const blockedInitial = { ...initial, email: 'blocked@example.com', purchaseId: 'blocked', position: 3, approvedAt: 3 };
      const activeRetro = { ...reentry, email: 'retro@example.com', purchaseId: 'retro', position: 4, approvedAt: 4 };
      const oldRetro = { ...reentry, email: 'legacy@example.com', purchaseId: 'legacy', position: 5, approvedAt: 5,
        manualRetro: false, legacyRetroEligible: true };
      const synchronized = {
        users: [
          { email: 'person@example.com', name: 'Pessoa' },
          { email: 'blocked@example.com', name: 'Bloqueada', depositLock: { active: true } },
          { email: 'retro@example.com', name: 'Retro' },
          { email: 'legacy@example.com', name: 'Antiga' }
        ],
        queueList: { 5: [initial, blockedInitial, activeRetro, oldRetro], 10: [] },
        cycleQueueList: { 5: [initial, blockedInitial, activeRetro, oldRetro], 10: [] }
      };
      render(synchronized, 5);
      assert.match(body.children[0].children[0].textContent, /Fila inicial: 1º/);
      assert.match(body.children[1].children[0].textContent, /Retroalimentação: 2º \(bloqueado\)/);
      assert.match(body.children[1].children[1].textContent, /bloqueada; retroalimentação 2º/);
      assert.match(body.children[2].children[0].textContent, /Retroalimentação: 1º/);
      assert.match(body.children[3].children[0].textContent, /Registro anterior — retroalimentação: 3º/);
      assert.match(body.children[3].children[2].textContent, /Registro anterior \(fila geral\)/);

      const tenRetro = { ...activeRetro, purchaseId: 'ten-retro', position: 1, approvedAt: 1 };
      const tenInitial = { ...initial, purchaseId: 'ten-initial', position: 2, approvedAt: 2, repurchaseApproved: false };
      const tenOverview = {
        users: [
          { email: 'person@example.com', name: 'Pessoa' },
          { email: 'retro@example.com', name: 'Retro' }
        ],
        queueList: { 5: [], 10: [tenRetro, tenInitial] },
        cycleQueueList: { 5: [], 10: [tenRetro, tenInitial] }
      };
      render(tenOverview, 10);
      assert.match(body.children[0].children[0].textContent, /Retroalimentação: 1º/);
      assert.match(body.children[1].children[0].textContent, /Fila inicial: 1º/);
      assert.match(body.children[1].children[1].textContent, /Fila 1 \(R\$ 10\)/);
    }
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
  let user = await login(userEmail);
  const quantityUser = await login(quantityUserEmail);
  const beforeQueueRead = await fs.readFile(usersFilePath, 'utf8');
  async function queues() {
    const response = await fetch(`${url}/api/queues`, { headers: { Cookie: user } });
    assert.equal(response.status, 200);
    return response.json();
  }
  let result = await queues();
  assert.deepEqual(result[5].map((entry) => [entry.position, entry.purchasedPositions]), [[1, 1], [2, 1]]);
  assert.deepEqual(result.legacy5.map((entry) => [entry.position, entry.entryType]), [
    [2, 'purchase'], [3, 'purchase'], [4, 'reentry']
  ]);
  assert.deepEqual(result.legacy5History.map((entry) => [entry.position, entry.status]), [
    [4, 'aguardando'], [null, 'concluida'], [null, 'removida']
  ]);
  assert.ok(result.legacy5.every((entry) => !Object.hasOwn(entry, 'email') && !Object.hasOwn(entry, 'purchaseId')));
  const adminQueuesResponse = await fetch(`${url}/api/queues`, { headers: { Cookie: admin } });
  const adminQueues = await adminQueuesResponse.json();
  assert.deepEqual(adminQueues.legacy5History, []);
  assert.ok(adminQueues.legacy5.every((entry) => entry.isMine === false));
  assert.equal((await fetch(`${url}/api/queues`)).status, 401);
  assert.equal(await fs.readFile(usersFilePath, 'utf8'), beforeQueueRead);
  assert.equal(result[10].length, 1);
  const approval = await fetch(`${url}/api/admin/purchases/new/status`, {
    method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'aprovado' })
  });
  assert.equal(approval.status, 200);
  const oldApproval = await fetch(`${url}/api/admin/purchases/old-pending/status`, {
    method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'aprovado' })
  });
  assert.equal(oldApproval.status, 200);
  const rejection = await fetch(`${url}/api/admin/purchases/denied/status`, {
    method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'rejeitado' })
  });
  assert.equal(rejection.status, 200);
  const excessPurchase = await fetch(`${url}/api/positions`, {
    method: 'POST', headers: { Cookie: quantityUser, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 4, positionValue: 5, confirmationId: 'purchase-excess' })
  });
  assert.equal(excessPurchase.status, 400);
  const threeFivePurchase = await fetch(`${url}/api/positions`, {
    method: 'POST', headers: { Cookie: quantityUser, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 3, positionValue: 5, confirmationId: 'purchase-three-five' })
  });
  assert.equal(threeFivePurchase.status, 201);
  const rejectedThreeFive = await fetch(`${url}/api/admin/purchases/purchase-three-five/status`, {
    method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'rejeitado' })
  });
  assert.equal(rejectedThreeFive.status, 200);
  const threeTenPurchase = await fetch(`${url}/api/positions`, {
    method: 'POST', headers: { Cookie: quantityUser, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 3, positionValue: 10, confirmationId: 'purchase-three-ten' })
  });
  assert.equal(threeTenPurchase.status, 400);
  const purchase = await fetch(`${url}/api/positions`, {
    method: 'POST', headers: { Cookie: user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 2, positionValue: 5, confirmationId: 'purchase-from-panel' })
  });
  assert.equal(purchase.status, 201);
  const overviewResponse = await fetch(`${url}/api/admin/overview`, { headers: { Cookie: admin } });
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  const request = overview.users.find((item) => item.email === userEmail).purchases
    .find((item) => item.id === 'purchase-from-panel');
  assert.equal(request.status, 'pendente');
  assert.equal(request.cycleUnlockInvoice, false);
  assert.equal(request.totalValue, 10);
  const newApproval = await fetch(`${url}/api/admin/purchases/purchase-from-panel/status`, {
    method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'aprovado' })
  });
  assert.equal(newApproval.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 100));
  result = await queues();
  assert.deepEqual(result[5].map((entry) => [entry.position, entry.purchasedPositions]),
    [[1, 1], [2, 1], [3, 2], [4, 1], [5, 2]]);
  assert.equal(result[10].length, 1);
  const persisted = JSON.parse(await fs.readFile(usersFilePath, 'utf8')).users[userEmail].state;
  assert.equal(persisted.positionPurchases.find((purchase) => purchase.id === 'new').queueOrigin, 'initial');
  assert.equal(persisted.positionPurchases.find((purchase) => purchase.id === 'purchase-from-panel').queueOrigin, 'initial');
  assert.equal(persisted.cycleReentries.length, 3);
  assert.equal(persisted.positionPurchases.find((purchase) => purchase.id === 'reviewed').cycleDepartures, undefined);
  assert.equal(persisted.positionPurchases.find((purchase) => purchase.id === 'ambiguous').queueOrigin, undefined);
  assert.equal(persisted.positionPurchases.find((purchase) => purchase.id === 'old-pending').queueOrigin, 'initial');
  assert.equal(persisted.positionPurchases.length, 9);
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server = createServer({ usersFilePath, supabaseEnabled: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  user = await login(userEmail);
  result = await queues();
  assert.deepEqual(result[5].map((entry) => [entry.position, entry.purchasedPositions]),
    [[1, 1], [2, 1], [3, 2], [4, 1], [5, 2]]);
  assert.deepEqual(result.legacy5History.map((entry) => entry.status), ['aguardando', 'concluida', 'removida']);
});

test('aprovação em ciclos mantém o resultado visível e preserva botões bloqueados', async () => {
  for (const file of ['index.html', path.join('public', 'index.html')]) {
    const html = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const loadStart = html.indexOf('    async function loadAdminCycles() {');
    const loadEnd = html.indexOf('    async function toggleCycleBlock(', loadStart);
    const approveStart = html.indexOf('    async function approveCyclePurchase(');
    const approveEnd = html.indexOf("    adminCyclesTab.addEventListener('click'", approveStart);
    assert.ok(loadStart !== -1 && loadEnd !== -1 && approveStart !== -1 && approveEnd !== -1);

    const buttons = [{ disabled: false }, { disabled: true }];
    const alerts = [];
    let postError = new Error('Caixa insuficiente');
    let overviewError = null;
    let postCount = 0;
    let pendingOverview;
    const context = {
      adminCyclesLoading: false, adminCyclesSaving: false, adminCyclesApprovalNotice: '',
      adminCyclesVersion: 0, adminSelectedCycle: 5,
      adminCycles: { hidden: false }, adminPanel: { hidden: false },
      adminCyclesBody: { querySelectorAll: () => buttons },
      adminCyclesMessage: { textContent: '' }, purchaseCash: { hidden: true },
      window: { alert: (message) => alerts.push(message) },
      console: { error() {} },
      request: async (url, options) => {
        if (options && options.method === 'POST') {
          postCount += 1;
          if (postError) throw postError;
          return {};
        }
        if (pendingOverview) return pendingOverview;
        if (overviewError) throw overviewError;
        return { positionLocks: {} };
      },
      renderAdminPositionLocks() {}, renderAdminCycles() {},
      selectedCycleOverview: (overview) => overview,
      loadAdminOverview: async () => {}, loadPurchaseCash: async () => {}
    };
    vm.runInNewContext(html.slice(loadStart, loadEnd) + html.slice(approveStart, approveEnd), context);
    const position = { email: 'fila@example.com', purchaseId: 'purchase', positionIndex: 0, approvedAt: 1 };

    await context.approveCyclePurchase('purchase', position);
    assert.match(alerts[0], /Caixa insuficiente.*Confira a fila/);
    assert.equal(buttons[0].disabled, false);
    assert.equal(buttons[1].disabled, true);
    await context.loadAdminCycles();
    assert.equal(context.adminCyclesMessage.textContent, alerts[0]);
    overviewError = new Error('Sem conexão');
    await context.loadAdminCycles();
    assert.match(context.adminCyclesMessage.textContent, /Caixa insuficiente.*Sem conexão/);
    overviewError = null;

    let finishOverview;
    pendingOverview = new Promise((resolve) => { finishOverview = resolve; });
    const oldRefresh = context.loadAdminCycles();
    await context.approveCyclePurchase('purchase', position);
    pendingOverview = null;
    finishOverview({ positionLocks: {} });
    await oldRefresh;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.adminCyclesMessage.textContent, alerts[1]);

    postError = null;
    await context.approveCyclePurchase('purchase', position);
    assert.match(context.adminCyclesMessage.textContent, /Aprovação registrada/);
    await context.loadAdminCycles();
    assert.match(context.adminCyclesMessage.textContent, /Aprovação registrada/);
    assert.equal(postCount, 3);

    context.purchaseCash.hidden = false;
    context.loadPurchaseCash = async () => { throw new Error('Falha ao atualizar o caixa'); };
    await context.approveCyclePurchase('purchase', position);
    assert.match(alerts[2], /aprovação foi registrada.*Falha ao atualizar o caixa/);
    assert.equal(buttons[0].disabled, true);
    assert.equal(postCount, 4);
  }
});
