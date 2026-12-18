const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID, scryptSync } = require('node:crypto');
const { createServer, createInitialState } = require('../server');

test('WhatsApp de suporte usa configuração persistente do Supabase e informa falhas', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-support-db-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const email = 'ericksanttos81@gmail.com';
  const admin = { email, name: 'ADM', role: 'admin', adminAccessProvisioned: true,
    accountGeneration: randomUUID(), passwordHash, state: createInitialState() };
  let setting = null;
  let failRead = false;
  let failWrite = false;
  const ok = (data) => new Response(JSON.stringify(data), { status: 200 });
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const resource = url.pathname.split('/').pop();
    if (resource === 'amigos_usuarios') return ok([{ email, name: admin.name, user_data: admin }]);
    if (resource === 'amigos_configuracoes' && url.searchParams.get('setting_name') === 'eq.support_whatsapp') {
      if (failRead) return new Response('Erro de leitura', { status: 503 });
      return ok(setting ? [{ setting_value: setting }] : []);
    }
    if (resource === 'amigos_configuracoes' && options.method === 'POST') {
      if (failWrite) return new Response('Erro de gravação', { status: 503 });
      const [row] = JSON.parse(options.body);
      assert.equal(row.setting_name, 'support_whatsapp');
      setting = row.setting_value;
      return new Response(null, { status: 204 });
    }
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(resource)) return ok([]);
    if (resource === 'amigos_caixa') return ok([]);
    if (resource === 'amigos_caixa_resumo') return ok({ totalEntriesCents: '0', totalExitsCents: '0' });
    if (resource === 'amigos_caixa_configuracao') return ok([{ automatico: false }]);
    throw new Error(`Chamada Supabase inesperada: ${options.method} ${resource}`);
  };
  const options = { usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret', fetchImpl };
  let server = createServer(options);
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
  assert.deepEqual(await (await call('/api/support-whatsapp')).json(), { number: '' });
  const login = await call('/api/login', null, { email, password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await call('/api/admin/support-whatsapp', cookie, { number: '+55 (11) 99999-9999' })).status, 200);
  assert.deepEqual(setting, { number: '5511999999999' });
  failWrite = true;
  assert.equal((await call('/api/admin/support-whatsapp', cookie, { number: '5511888888888' })).status, 503);
  assert.deepEqual(await (await call('/api/support-whatsapp')).json(), { number: '5511999999999' });
  failRead = true;
  assert.equal((await call('/api/support-whatsapp')).status, 503);
  failRead = false;
  await close();
  server = createServer(options);
  await start();
  assert.deepEqual(await (await call('/api/support-whatsapp')).json(), { number: '5511999999999' });
});

test('resultado incerto da aprovação no Supabase não duplica o Caixa após reiniciar', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amigos-recommitment-db-'));
  const usersFilePath = path.join(directory, 'users.json');
  const password = 'senha-segura-123';
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const adminEmail = 'ericksanttos81@gmail.com';
  const userEmail = 'test-db@example.com';
  const admin = { email: adminEmail, name: 'ADM', role: 'admin', adminAccessProvisioned: true,
    accountGeneration: randomUUID(), passwordHash, state: createInitialState() };
  const user = { email: userEmail, name: 'Usuário', accountGeneration: randomUUID(), passwordHash, state: createInitialState() };
  const rows = new Map([admin, user].map((item) => [item.email, {
    email: item.email, name: item.name, cpf: null, pix_key: null, user_data: structuredClone(item)
  }]));
  const cash = [];
  let loseDecisionResponse = true;
  const ok = (data) => new Response(JSON.stringify(data), { status: 200 });
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    const resource = url.pathname.split('/').pop();
    const body = options.body ? JSON.parse(options.body) : null;
    if (resource === 'amigos_usuarios') {
      if (options.method === 'GET') return ok([...rows.values()]);
      for (const row of body) rows.set(row.email, structuredClone(row));
      return new Response(null, { status: 204 });
    }
    if (['amigos_pix_config', 'amigos_configuracoes'].includes(resource)) return ok([]);
    if (resource === 'amigos_configurar_recompromisso') {
      rows.get(body.p_email).user_data.recommitmentConfig = structuredClone(body.p_config);
      return ok(body.p_config);
    }
    if (resource === 'amigos_solicitar_recompromisso') {
      assert.deepEqual(body.p_config, rows.get(adminEmail).user_data.recommitmentConfig);
      rows.get(body.p_email).user_data.recommitments = structuredClone(body.p_records);
      return ok(body.p_records);
    }
    if (resource === 'amigos_decidir_recompromisso') {
      const owner = rows.get(body.p_email).user_data;
      const record = owner.recommitments.find((item) => item.id === body.p_id);
      assert.equal(record.status, 'pendente');
      assert.equal(body.p_entry.amount_cents, record.amountCents);
      record.status = body.p_decision;
      record.decidedAt = body.p_entry.created_at;
      if (body.p_decision === 'aprovado') cash.push(body.p_entry);
      if (loseDecisionResponse) {
        loseDecisionResponse = false;
        return new Response('Resposta perdida após o commit', { status: 503 });
      }
      return ok({ records: owner.recommitments, duplicate: false });
    }
    if (resource === 'amigos_caixa') return ok(cash);
    if (resource === 'amigos_caixa_resumo') return ok({
      totalEntriesCents: String(cash.reduce((sum, entry) => sum + entry.amount_cents, 0)),
      totalExitsCents: '0'
    });
    if (resource === 'amigos_caixa_configuracao') return ok([{ automatico: false }]);
    throw new Error(`Chamada Supabase inesperada: ${options.method} ${resource}`);
  };
  let now = Date.parse('2026-12-18T02:59:59Z');
  const options = { usersFilePath, supabaseUrl: 'https://test.supabase.co', supabaseSecretKey: 'test-secret',
    fetchImpl, recommitmentNow: () => now };
  let server = createServer(options);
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
  assert.equal((await call('/api/admin/recommitment', adminCookie, {
    weekday: 5, qrCodeSrc: 'data:image/png;base64,AAAA',
    copyPasteCode: '000201540512.345802BR', amount: ''
  })).status, 200);
  now += 1000;
  assert.equal((await call('/api/recommitment/request', userCookie, {})).status, 200);
  const records = (await (await call('/api/admin/recommitment', adminCookie)).json()).records;
  const decision = { email: userEmail, id: records[0].id, decision: 'aprovado' };
  assert.equal((await call('/api/admin/recommitment/decision', adminCookie, decision)).status, 503);
  assert.equal(cash.length, 1);
  assert.equal((await call('/api/admin/recommitment/decision', adminCookie, decision)).status, 503);
  await close();
  server = createServer(options);
  await start();
  adminCookie = await login(adminEmail);
  userCookie = await login(userEmail);
  assert.equal((await (await call('/api/admin/recommitment/decision', adminCookie, decision)).json()).duplicate, true);
  assert.equal((await (await call('/api/admin/cash', adminCookie)).json()).totalEntriesCents, '1234');
  assert.equal((await (await call('/api/recommitment', userCookie)).json()).paid, true);
  assert.equal(cash.length, 1);
});
