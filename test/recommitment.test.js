const test = require('node:test');
const assert = require('node:assert/strict');
const { occurrence, pixAmountCents, scheduleConfiguration, status } = require('../recommitment');
const { createServer, createInitialState } = require('../server');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, scryptSync } = require('node:crypto');

test('identifica o valor no campo EMV 54 e rejeita payload incompleto', () => {
  assert.equal(pixAmountCents('000201540512.345802BR'), 1234);
  assert.equal(pixAmountCents('0002015802BR'), null);
  assert.equal(pixAmountCents('5905JOSÉ54045.00'), 500);
  assert.throws(() => pixAmountCents('540512'));
  assert.throws(() => pixAmountCents('5401x'));
  assert.throws(() => pixAmountCents('00020154011' + '54011'));
});

test('aplica alterações no próximo ciclo sem alterar a cobrança vigente', () => {
  const initial = { weekday: 5, amountCents: 500, qrCodeSrc: 'qr1', copyPasteCode: 'pix1' };
  const changed = { weekday: 1, amountCents: 1000, qrCodeSrc: 'qr2', copyPasteCode: 'pix2' };
  const config = scheduleConfiguration(null, initial, Date.parse('2026-12-14T12:00:00Z'));
  const friday = Date.parse('2026-12-18T03:00:00Z');
  const followingFriday = Date.parse('2026-12-25T03:00:00Z');
  const followingMonday = Date.parse('2026-12-28T03:00:00Z');
  assert.equal(scheduleConfiguration(null, initial, friday).versions[0].firstDueAt, followingFriday);
  assert.deepEqual(scheduleConfiguration(config, initial, friday + 1000), config);
  const updated = scheduleConfiguration(config, changed, friday + 1000);
  assert.equal(status(updated, [], friday + 1000).amountCents, 500);
  const between = status(updated, [{ cycle: friday, status: 'aprovado' }], followingFriday);
  assert.equal(between.blocked, false);
  assert.equal(between.nextDueAt, followingMonday);
  const next = status(updated, [{ cycle: friday, status: 'aprovado' }], followingMonday);
  assert.equal(next.blocked, true);
  assert.equal(next.amountCents, 1000);
});

test('calcula o início semanal à meia-noite de São Paulo e o status de cada ciclo', () => {
  const before = Date.parse('2026-12-18T02:59:59Z');
  const due = Date.parse('2026-12-18T03:00:00Z');
  const next = Date.parse('2026-12-25T03:00:00Z');
  const config = { weekday: 5, firstDueAt: due, amountCents: 1234, qrCodeSrc: '', copyPasteCode: '' };
  assert.equal(occurrence(5, before, true), due);
  assert.equal(status(config, [], before).blocked, false);
  assert.equal(status(config, [], due).blocked, true);
  const paid = status(config, [{ cycle: due, status: 'aprovado' }], due);
  assert.equal(paid.blocked, false);
  assert.equal(paid.nextDueAt, next);
  assert.equal(status(config, [{ cycle: due, status: 'aprovado' }], next).blocked, true);
});

test('configura, bloqueia, recusa e aprova com entrada única no caixa e persistência', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-recommitment-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const userEmail = 'recommitment@example.com';
  await fs.writeFile(usersFilePath, JSON.stringify({ users: {
    [adminEmail]: { email: adminEmail, name: 'ADM', passwordHash, role: 'admin', adminAccessProvisioned: true, state: createInitialState() },
    [userEmail]: { email: userEmail, name: 'Usuário', passwordHash, state: createInitialState() }
  } }));
  let now = Date.parse('2026-12-18T02:59:59Z');
  let server = createServer({ usersFilePath, supabaseEnabled: false, recommitmentNow: () => now });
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
  const login = async (email) => {
    const response = await call('/api/login', null, { email, password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  };
  let adminCookie = await login(adminEmail);
  let userCookie = await login(userEmail);
  const qrCodeSrc = 'data:image/png;base64,AAAA';
  const settings = { weekday: 5, qrCodeSrc, copyPasteCode: '000201540512.345802BR', amount: '99,00' };
  assert.equal((await call('/api/admin/recommitment', userCookie, settings)).status, 403);
  assert.equal((await call('/api/admin/recommitment', adminCookie, {
    ...settings, copyPasteCode: '0002015802BR', amount: ''
  })).status, 400);
  const saved = await call('/api/admin/recommitment', adminCookie, settings);
  assert.equal(saved.status, 200);
  const config = (await saved.json()).config.versions[0];
  assert.equal(config.qrCodeSrc, qrCodeSrc);
  assert.equal(config.copyPasteCode, settings.copyPasteCode);
  assert.equal(config.amountCents, 1234);
  assert.equal(config.firstDueAt, Date.parse('2026-12-18T03:00:00Z'));
  assert.equal((await call('/api/queues', userCookie)).status, 200);
  now += 1000;
  const blocked = await call('/api/queues', userCookie);
  assert.equal(blocked.status, 423);
  assert.equal((await blocked.json()).recommitment.amountCents, 1234);
  const submitted = await call('/api/recommitment/request', userCookie, {});
  assert.equal((await submitted.json()).requestStatus, 'pendente');
  await call('/api/recommitment/request', userCookie, {});
  let records = (await (await call('/api/admin/recommitment', adminCookie)).json()).records;
  assert.equal(records.length, 1);
  assert.equal((await call('/api/admin/recommitment/decision', adminCookie, {
    email: userEmail, id: records[0].id, decision: 'rejeitado'
  })).status, 200);
  assert.equal((await call('/api/queues', userCookie)).status, 423);
  assert.equal((await (await call('/api/admin/cash', adminCookie)).json()).totalEntriesCents, '0');
  await call('/api/recommitment/request', userCookie, {});
  records = (await (await call('/api/admin/recommitment', adminCookie)).json()).records;
  assert.equal(records.length, 2);
  const decision = { email: userEmail, id: records[1].id, decision: 'aprovado' };
  const rename = fs.rename;
  fs.rename = async (source, target) => {
    if (target === usersFilePath) throw new Error('Falha simulada de armazenamento');
    return rename(source, target);
  };
  try {
    assert.equal((await call('/api/admin/recommitment/decision', adminCookie, decision)).status, 503);
  } finally {
    fs.rename = rename;
  }
  assert.equal((await call('/api/queues', userCookie)).status, 423);
  assert.equal((await (await call('/api/admin/cash', adminCookie)).json()).totalEntriesCents, '0');
  assert.equal((await call('/api/admin/recommitment/decision', adminCookie, decision)).status, 200);
  assert.equal((await (await call('/api/admin/recommitment/decision', adminCookie, decision)).json()).duplicate, true);
  assert.equal((await (await call('/api/admin/cash', adminCookie)).json()).totalEntriesCents, '1234');
  assert.equal((await call('/api/queues', userCookie)).status, 200);
  assert.equal((await (await call('/api/recommitment', userCookie)).json()).paid, true);
  await close();
  server = createServer({ usersFilePath, supabaseEnabled: false, recommitmentNow: () => now });
  await start();
  adminCookie = await login(adminEmail);
  userCookie = await login(userEmail);
  assert.equal((await (await call('/api/admin/cash', adminCookie)).json()).totalEntriesCents, '1234');
  assert.equal((await (await call('/api/recommitment', userCookie)).json()).paid, true);
  now = Date.parse('2026-12-25T03:00:00Z');
  assert.equal((await call('/api/queues', userCookie)).status, 423);
  await call('/api/recommitment/request', userCookie, {});
  records = (await (await call('/api/admin/recommitment', adminCookie)).json()).records;
  const pending = records[records.length - 1];
  const changed = await call('/api/admin/recommitment', adminCookie, {
    weekday: 1, qrCodeSrc, copyPasteCode: '0002015802BR', amount: '7,50'
  });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).config.versions.at(-1).amountCents, 750);
  assert.equal((await (await call('/api/recommitment', userCookie)).json()).amountCents, 1234);
  assert.equal((await call('/api/admin/recommitment/decision', adminCookie, {
    email: userEmail, id: pending.id, decision: 'aprovado'
  })).status, 200);
  assert.equal((await (await call('/api/admin/cash', adminCookie)).json()).totalEntriesCents, '2468');
  now = Date.parse('2027-01-01T03:00:00Z');
  assert.equal((await call('/api/queues', userCookie)).status, 200);
  now = Date.parse('2027-01-04T03:00:00Z');
  const nextStatus = await (await call('/api/recommitment', userCookie)).json();
  assert.equal(nextStatus.blocked, true);
  assert.equal(nextStatus.amountCents, 750);
});
