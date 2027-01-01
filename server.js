const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify, isDeepStrictEqual } = require('node:util');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { SMTPClient } = require('emailjs');
const recommitment = require('./recommitment');
const { syncQueueMovements, moveQueuePosition, deferQueuePosition } = require('./queue-movement');
const { initialQuantity } = require('./retro-checkout');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const USERS_FILE = process.env.USERS_FILE || path.join(__dirname, 'users.json');
const ADMIN_EMAIL = 'ericksanttos81@gmail.com';
const ENTRY_CREDITS = 5;
const RETURN_CREDITS = 10;
const PAYMENT_PLAN_AMOUNTS = [5, 10, 15, 20, 25];
const POSITION_PURCHASE_COOLDOWN_MS = 120000;
const PAYMENT_PLAN_TABLES = ['amigos_pix_config', 'amigos_configuracoes'];
const MAX_QR_CODE_SOURCE_LENGTH = 32768;
const MAX_PIX_COPY_PASTE_LENGTH = 2048;
const PURCHASE_HISTORY_CLEANUP_BATCH_SIZE = 50;
const scryptAsync = promisify(scrypt);
const RESET_CODE_TTL_MS = 10 * 60 * 1000;
const RESET_REQUEST_COOLDOWN_MS = 60 * 1000;
const RESET_CODE_MAX_ATTEMPTS = 5;

class HttpError extends Error {
  constructor(status, message, code, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function createDefaultPaymentPlans() {
  return Object.fromEntries(PAYMENT_PLAN_AMOUNTS.map((amount) => [
    amount,
    { qrCodeSrc: '', copyPasteCode: '' }
  ]));
}

function isValidQrCodeSource(value) {
  if (!value) return true;
  if (value.length > MAX_QR_CODE_SOURCE_LENGTH) return false;
  if (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z\d+/]+={0,2}$/i.test(value)) return true;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function validatePaymentPlans(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Informe as configurações de Pix de todos os planos.', 'INVALID_PAYMENT_PLANS');
  }

  const paymentPlans = {};
  const amounts = new Set([...PAYMENT_PLAN_AMOUNTS, ...Object.keys(value).map(Number)]);
  for (const amount of amounts) {
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 9999999 || !Object.hasOwn(value, String(amount))) {
      throw new HttpError(400, 'O valor da configuração Pix é inválido.', 'INVALID_PAYMENT_PLAN');
    }
    const plan = value[String(amount)];
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
      throw new HttpError(400, `A configuração de Pix para R$ ${amount} está inválida.`, 'INVALID_PAYMENT_PLAN');
    }
    const qrCodeSrc = typeof plan.qrCodeSrc === 'string' ? plan.qrCodeSrc.trim() : null;
    const copyPasteCode = typeof plan.copyPasteCode === 'string' ? plan.copyPasteCode.trim() : null;
    if (
      qrCodeSrc === null ||
      copyPasteCode === null ||
      !isValidQrCodeSource(qrCodeSrc) ||
      copyPasteCode.length > MAX_PIX_COPY_PASTE_LENGTH
    ) {
      throw new HttpError(400, `Confira os dados da configuração de Pix para R$ ${amount}.`, 'INVALID_PAYMENT_PLAN');
    }
    paymentPlans[amount] = { qrCodeSrc, copyPasteCode };
  }
  return paymentPlans;
}

function validateRecommitmentSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Number.isInteger(value.weekday) || value.weekday < 0 || value.weekday > 6) {
    throw new HttpError(400, 'Escolha um dia válido para o recompromisso.', 'INVALID_RECOMMITMENT_CONFIG');
  }
  const qrCodeSrc = typeof value.qrCodeSrc === 'string' ? value.qrCodeSrc.trim() : '';
  const copyPasteCode = typeof value.copyPasteCode === 'string' ? value.copyPasteCode.trim() : '';
  if (!qrCodeSrc || !isValidQrCodeSource(qrCodeSrc) || !copyPasteCode ||
      copyPasteCode.length > MAX_PIX_COPY_PASTE_LENGTH) {
    throw new HttpError(400, 'Informe uma imagem de QR Code e o código Pix válidos.', 'INVALID_RECOMMITMENT_CONFIG');
  }
  let embeddedAmount;
  try {
    embeddedAmount = recommitment.pixAmountCents(copyPasteCode);
  } catch (error) {
    throw new HttpError(400, `Código Pix inválido: ${error.message}`, 'INVALID_RECOMMITMENT_PIX');
  }
  const manual = typeof value.amount === 'string' ? value.amount.trim() : '';
  const match = /^(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(manual);
  const manualAmount = match ? Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) : 0;
  const amountCents = embeddedAmount === null ? manualAmount : embeddedAmount;
  if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > 999999999) {
    throw new HttpError(400, 'Informe um valor válido para o recompromisso.', 'INVALID_RECOMMITMENT_AMOUNT');
  }
  return { weekday: value.weekday, qrCodeSrc, copyPasteCode, amountCents };
}

function normalizeStoredPaymentPlans(value) {
  const storedPlans = value && typeof value === 'object' && !Array.isArray(value)
    ? value.paymentPlans || value.payment_plans || value
    : {};
  const paymentPlans = createDefaultPaymentPlans();
  const extraAmounts = Object.keys(storedPlans).map(Number)
    .filter((amount) => Number.isSafeInteger(amount) && amount >= 1 && amount <= 9999999);
  for (const amount of new Set([...PAYMENT_PLAN_AMOUNTS, ...extraAmounts])) {
    const plan = storedPlans[String(amount)];
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) continue;
    const qrCodeSrc = typeof plan.qrCodeSrc === 'string' ? plan.qrCodeSrc.trim() : '';
    const copyPasteCode = typeof plan.copyPasteCode === 'string' ? plan.copyPasteCode.trim() : '';
    paymentPlans[amount] = {
      qrCodeSrc: isValidQrCodeSource(qrCodeSrc) ? qrCodeSrc : '',
      copyPasteCode: copyPasteCode.length <= MAX_PIX_COPY_PASTE_LENGTH ? copyPasteCode : ''
    };
    for (const key of ['checkout_url', 'checkout_url_10']) {
      if (typeof plan[key] === 'string' && isValidCheckoutUrl(plan[key])) {
        paymentPlans[amount][key] = plan[key].trim();
      }
    }
  }
  return paymentPlans;
}

function isValidCheckoutUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  const raw = value.trim();
  if (!raw) return true;
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

const CHECKOUT_PLANS = {
  '5-1': [5, 'checkout_url'],
  '5-2': [10, 'checkout_url'],
  '5-3': [15, 'checkout_url'],
  '10-1': [10, 'checkout_url_10'],
  '10-2': [20, 'checkout_url'],
  '10-3': [30, 'checkout_url']
};

function getCheckoutUrl(paymentPlans, unitValue, quantity) {
  const mapping = CHECKOUT_PLANS[`${unitValue}-${quantity}`];
  if (!mapping) return '';
  const plan = paymentPlans[mapping[0]];
  return plan && plan[mapping[1]] || '';
}

function hasPaymentForPosition(paymentPlans, unitValue, quantity) {
  const plan = paymentPlans[unitValue * quantity];
  return Boolean(getCheckoutUrl(paymentPlans, unitValue, quantity) ||
    (plan && plan.qrCodeSrc && plan.copyPasteCode));
}

function validateAppDownloadUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) throw new HttpError(400, 'Informe o link de download do aplicativo.', 'APP_DOWNLOAD_URL_REQUIRED');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, 'Link inválido. Use um endereço completo, como https://...', 'APP_DOWNLOAD_URL_INVALID');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || raw.length > 2048) {
    throw new HttpError(400, 'O link deve começar com http:// ou https:// e ter até 2048 caracteres.', 'APP_DOWNLOAD_URL_INVALID');
  }
  return parsed.href;
}

function validateSupportWhatsapp(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^[+\d\s().-]+$/.test(value)) {
    throw new HttpError(400, 'Informe um número de WhatsApp válido com DDI e DDD.', 'INVALID_SUPPORT_WHATSAPP');
  }
  const digits = value.replace(/\D/g, '');
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    throw new HttpError(400, 'Informe um número de WhatsApp válido com DDI e DDD (8 a 15 dígitos).', 'INVALID_SUPPORT_WHATSAPP');
  }
  return digits;
}

function validateNewYearCampaignConfig(value, users) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.releaseToAll !== 'boolean' || !Array.isArray(value.allowedEmails) ||
      value.allowedEmails.length > 500) {
    throw new HttpError(400, 'Confira as opções de público da atualização.', 'INVALID_CAMPAIGN_CONFIG');
  }
  const startsAt = typeof value.startsAt === 'string' ? value.startsAt.trim() : '';
  const timestamp = Date.parse(startsAt);
  if (startsAt && (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== startsAt)) {
    throw new HttpError(400, 'Informe uma data e hora válidas para liberar a atualização.', 'INVALID_CAMPAIGN_DATE');
  }
  const allowedEmails = [...new Set(value.allowedEmails.map((email) => normalizeEmailAddress(email)))];
  if (allowedEmails.some((email) => !email || !users[email] || isAuthorizedAdministrator(users[email], email))) {
    throw new HttpError(400, 'A lista contém usuário inválido ou conta administrativa.', 'INVALID_CAMPAIGN_USERS');
  }
  return { releaseToAll: value.releaseToAll, startsAt, allowedEmails };
}

function isNewYearCampaignAvailable(config, email, now = Date.now()) {
  if (!config || (config.startsAt && Date.parse(config.startsAt) > now)) return false;
  return config.releaseToAll === true || (Array.isArray(config.allowedEmails) && config.allowedEmails.includes(email));
}

function normalizeNewYearCampaignConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { releaseToAll: false, startsAt: '', allowedEmails: [], version: 0 };
  }
  return {
    releaseToAll: value.releaseToAll === true,
    startsAt: typeof value.startsAt === 'string' ? value.startsAt : '',
    allowedEmails: Array.isArray(value.allowedEmails)
      ? [...new Set(value.allowedEmails.map(normalizeEmailAddress).filter(Boolean))]
      : [],
    version: Number.isSafeInteger(value.version) && value.version >= 0 ? value.version : 0
  };
}

function normalizeMaintenanceConfig(value) {
  return {
    active: Boolean(value && value.active === true),
    allowedEmails: Array.isArray(value && value.allowedEmails)
      ? [...new Set(value.allowedEmails.map(normalizeEmailAddress).filter(Boolean))]
      : []
  };
}

function localCampaignDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function normalizeDesignerUpdate(value) {
  const config = {
    version: '2027-designer-1',
    activeForAll: false,
    targetedEmails: [],
    scheduledAt: null,
    scheduleMode: 'none'
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return config;
  if (typeof value.version === 'string' && value.version.trim()) config.version = value.version.trim().slice(0, 80);
  config.activeForAll = value.activeForAll === true;
  if (Array.isArray(value.targetedEmails)) {
    config.targetedEmails = [...new Set(value.targetedEmails
      .filter((email) => typeof email === 'string')
      .map(normalizeEmailAddress)
      .filter(Boolean))];
  }
  if (Number.isFinite(Number(value.scheduledAt)) && Number(value.scheduledAt) > 0) {
    config.scheduledAt = Number(value.scheduledAt);
  }
  if (value.scheduleMode === 'scheduled') config.scheduleMode = 'scheduled';
  return config;
}

function hasConfiguredPaymentPlans(paymentPlans) {
  return Object.values(paymentPlans).some((plan) =>
    plan.qrCodeSrc || plan.copyPasteCode || plan.checkout_url || plan.checkout_url_10
  );
}

function getExtraPaymentPlans(users, cycleQueueList) {
  const amounts = new Set([30, ...Object.keys(users.paymentPlans).map(Number)]);
  for (const unitValue of [5, 10]) {
    for (const entry of cycleQueueList[unitValue]) {
      const amount = unitValue * entry.purchasedPositions;
      if (Number.isSafeInteger(amount) && amount >= 1 && amount <= 9999999) amounts.add(amount);
    }
  }
  return [...amounts].filter((amount) => !PAYMENT_PLAN_AMOUNTS.includes(amount)).sort((a, b) => a - b).map((amount) => ({
    unitValue: amount,
    ...(users.paymentPlans[amount] || { qrCodeSrc: '', copyPasteCode: '' }),
    qrCodeConfigured: Boolean(users.paymentPlans[amount] && users.paymentPlans[amount].qrCodeSrc),
    copyPasteConfigured: Boolean(users.paymentPlans[amount] && users.paymentPlans[amount].copyPasteCode)
  }));
}

function createInitialState() {
  return {
    balance: 0,
    nextPositionId: 1,
    needsNextCycle: false,
    positions: [],
    dailyPositionPurchases: [],
    positionPurchases: [],
    positionPurchaseCooldownStartedAt: 0,
    positionPurchaseCooldownUntil: 0
  };
}

function resetTestState(state, isAdmin) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('Estado de usuário inválido.');
  }
  const reset = {
    ...state,
    positionPurchases: [],
    cycleReentries: [],
    cycleDeletions: [],
    positions: [],
    dailyPositionPurchases: [],
    needsNextCycle: false
  };
  delete reset.manualCycleBlock;
  delete reset.creditCycles;
  if (!isAdmin) reset.balance = 0;
  return reset;
}

function getDepositRequirement(state) {
  const approved = Array.isArray(state.positionPurchases)
    ? state.positionPurchases
      .filter((purchase) => purchase && purchase.source !== 'referral_bonus' && purchase.status === 'aprovado' && [5, 10].includes(purchase.unitValue) && Number.isInteger(purchase.quantity) && purchase.quantity >= 1 && purchase.quantity <= 3)
      .sort((a, b) => (Number(b.approvedAt) || 0) - (Number(a.approvedAt) || 0))
    : [];
  const latest = approved[0];
  return latest
    ? { unitValue: latest.unitValue, quantity: latest.quantity, amount: latest.unitValue * latest.quantity }
    : { unitValue: 5, quantity: 1, amount: 5 };
}

function getDepositLock(state) {
  const manual = state && state.manualCycleBlock;
  if (manual !== undefined && manual !== null) {
    if (typeof manual !== 'object' || Array.isArray(manual) || typeof manual.active !== 'boolean') {
      throw new Error('Bloqueio administrativo inválido.');
    }
    if (manual.active) {
      if (![5, 10].includes(manual.unitValue) || !Number.isSafeInteger(manual.quantity) || manual.quantity < 1 ||
          !Number.isSafeInteger(manual.amount) || manual.amount !== manual.unitValue * manual.quantity ||
          manual.amount > 9999999 || typeof manual.id !== 'string' || !manual.id ||
          !['purchase', 'reentry'].includes(manual.sourceType) || typeof manual.sourceId !== 'string' || !manual.sourceId ||
          !Number.isSafeInteger(manual.positionIndex) || manual.positionIndex < 0 ||
          !Number.isSafeInteger(manual.approvedAt) || manual.approvedAt < 0) {
        throw new Error('Bloqueio administrativo inválido.');
      }
      return { active: true, unitValue: manual.unitValue, quantity: manual.quantity, amount: manual.amount,
        kind: 'manual', ...(manual.id.startsWith('stage3:') ? { stage3Checkout: true } : {}) };
    }
  }
  if (!state || state.needsNextCycle !== true) return { active: false, unitValue: null, quantity: 0, amount: 0 };
  return { active: true, ...getDepositRequirement(state) };
}

function isFiveValueQueueEntryBlocked(users, entry) {
  const owner = users.users[entry.email];
  return Boolean(owner && getDepositLock(owner.state).active);
}

function getPositionPurchaseCooldown(state, now = Date.now()) {
  const startedAt = Number(state.positionPurchaseCooldownStartedAt);
  const until = Number(state.positionPurchaseCooldownUntil);
  if (
    !Number.isFinite(startedAt) ||
    !Number.isFinite(until) ||
    until <= startedAt ||
    until <= now
  ) {
    state.positionPurchaseCooldownStartedAt = 0;
    state.positionPurchaseCooldownUntil = 0;
    return null;
  }
  return { startedAt, until };
}

function createPosition(state, stage) {
  const position = {
    id: state.nextPositionId++,
    entryCredits: ENTRY_CREDITS,
    stage,
    status: 'active'
  };
  state.positions.push(position);
  return position;
}

function getPositionDay(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

const DAILY_PURCHASE_LIMIT_REAIS = 15;

// Teto diário em reais: conta só compras APROVADAS no dia da aprovação (fuso de São Paulo).
// Pedidos pendentes ou recusados não entram no total.
function getDailyPositionCount(state, date = new Date()) {
  const today = getPositionDay(date);
  let reais = 0;
  for (const purchase of Array.isArray(state.positionPurchases) ? state.positionPurchases : []) {
    if (!purchase || purchase.status !== 'aprovado' || purchase.source === 'referral_bonus') continue;
    if (![5, 10].includes(purchase.unitValue) || !Number.isInteger(purchase.quantity) || purchase.quantity < 1) continue;
    if (!Number.isSafeInteger(purchase.approvedAt) || purchase.approvedAt < 1) continue;
    if (getPositionDay(new Date(purchase.approvedAt)) !== today) continue;
    reais += purchase.unitValue * purchase.quantity;
  }
  return reais;
}

function getPositionPurchaseSummary(state) {
  const summary = { total: 0, byValue: { 5: 0, 10: 0 } };
  if (!Array.isArray(state.positionPurchases)) return summary;
  for (const purchase of state.positionPurchases) {
    if (![5, 10].includes(purchase.unitValue) || !Number.isInteger(purchase.quantity) || purchase.quantity < 1) {
      continue;
    }
    summary.total += purchase.quantity;
    summary.byValue[purchase.unitValue] += purchase.quantity;
  }
  return summary;
}

function isActiveReferralPurchase(purchase) {
  return Boolean(purchase && purchase.source !== 'referral_bonus' && purchase.status === 'aprovado' &&
    [5, 10].includes(purchase.unitValue) && Number.isInteger(purchase.quantity) &&
    purchase.quantity >= 1 && purchase.quantity <= 3);
}

function getReferredUserId(user, email) {
  return typeof user.accountGeneration === 'string' && user.accountGeneration.trim()
    ? user.accountGeneration.trim()
    : email;
}

function getCycleReentries(state) {
  const entries = !state || state.cycleReentries === undefined ? [] : state.cycleReentries;
  if (!Array.isArray(entries)) throw new Error('Histórico de recompras inválido.');
  const ids = new Set();
  const sources = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id ||
        !['purchase', 'reentry'].includes(entry.sourceType) ||
        typeof entry.sourceId !== 'string' || !entry.sourceId ||
        !Number.isSafeInteger(entry.sourcePositionIndex) || entry.sourcePositionIndex < 0 ||
        (entry.sourceType === 'reentry' && entry.sourcePositionIndex !== 0) ||
        ![5, 10].includes(entry.unitValue) || !Number.isSafeInteger(entry.approvedAt) ||
        entry.approvedAt < 1 || typeof entry.cycleApproved !== 'boolean' ||
        (entry.stage3Approved !== undefined && typeof entry.stage3Approved !== 'boolean') ||
        (entry.manualRetro !== undefined && typeof entry.manualRetro !== 'boolean') ||
        (entry.manualRetro === true && (entry.unitValue !== 5 || entry.sourceType !== 'purchase' ||
          entry.sourcePositionIndex !== 0 || !Number.isSafeInteger(entry.quantity) ||
          entry.quantity < 1 || entry.quantity > 3)) ||
        (entry.quantity !== undefined && (!Number.isSafeInteger(entry.quantity) || entry.quantity < 1))) {
      throw new Error('Registro de recompra inválido.');
    }
    const source = JSON.stringify([entry.sourceType, entry.sourceId, entry.sourcePositionIndex]);
    if (ids.has(entry.id) || sources.has(source)) throw new Error('Registro de recompra duplicado.');
    ids.add(entry.id);
    sources.add(source);
  }
  return entries;
}

function getManualRetroReserve(users) {
  let total = 0n;
  for (const owner of Object.values(users.users)) {
    for (const entry of getCycleReentries(owner.state || {})) {
      if (entry.manualRetro === true && entry.stage3Approved !== true) {
        total += BigInt(entry.quantity) * 500n;
      }
    }
  }
  return total;
}

// A Etapa 3 devolve metade ao saldo e a outra metade vira uma nova posição de retroalimentação no fim da fila geral.
function createRetroalimentationEntry(users, entry) {
  const allCycles = { 5: [], 10: [] };
  buildQueues(users, allCycles);
  const latest = [5, 10].reduce((max, key) =>
    allCycles[key].reduce((value, item) => Math.max(value, item.approvedAt), max), 0);
  if (!Number.isSafeInteger(latest + 1)) throw new Error('Ordem da fila inválida.');
  return {
    id: randomUUID(), sourceType: 'reentry', sourceId: entry.id, sourcePositionIndex: 0,
    unitValue: entry.unitValue, quantity: entry.quantity === undefined ? 1 : entry.quantity,
    approvedAt: Math.max(Date.now(), latest + 1), cycleApproved: false
  };
}

function getCycleDeletions(state) {
  const deletions = !state || state.cycleDeletions === undefined ? [] : state.cycleDeletions;
  if (!Array.isArray(deletions)) throw new Error('Histórico de exclusões de ciclos inválido.');
  const keys = new Set();
  for (const item of deletions) {
    if (!item || !['purchase', 'reentry'].includes(item.sourceType) ||
        typeof item.sourceId !== 'string' || !item.sourceId ||
        !Number.isSafeInteger(item.positionIndex) || item.positionIndex < 0 ||
        (item.sourceType === 'reentry' && item.positionIndex !== 0) ||
        !Number.isSafeInteger(item.approvedAt) || item.approvedAt < 0) {
      throw new Error('Exclusão de ciclo inválida.');
    }
    const key = JSON.stringify([item.sourceType, item.sourceId, item.positionIndex, item.approvedAt]);
    if (keys.has(key)) throw new Error('Exclusão de ciclo duplicada.');
    keys.add(key);
  }
  return deletions;
}

function isCycleDeleted(state, sourceType, sourceId, positionIndex, approvedAt) {
  return getCycleDeletions(state).some((item) => item.sourceType === sourceType &&
    item.sourceId === sourceId && item.positionIndex === positionIndex && item.approvedAt === approvedAt);
}

function requireExistingCyclePosition(state, sourceType, sourceId, positionIndex, approvedAt) {
  if (isCycleDeleted(state, sourceType, sourceId, positionIndex, approvedAt)) {
    throw new HttpError(409, 'Esta posição foi excluída. Atualize o painel.', 'CYCLE_POSITION_DELETED');
  }
}

function purchaseQueueSlots(purchase) {
  if (purchase.singleCycleSlot !== undefined &&
      (typeof purchase.singleCycleSlot !== 'boolean' || (purchase.singleCycleSlot && purchase.unitValue !== 10))) {
    throw new Error('Quantidade de vagas do ciclo inválida.');
  }
  if (purchase.consolidatedQueue !== undefined &&
      (typeof purchase.consolidatedQueue !== 'boolean' ||
       (purchase.consolidatedQueue && purchase.unitValue !== 5))) {
    throw new Error('Fila consolidada inválida.');
  }
  return purchase.singleCycleSlot || purchase.consolidatedQueue ? 1 : purchase.quantity;
}

function getPurchaseQueueQuantity(purchase) {
  if (purchase.cycleRestartQueue !== true) return purchase.quantity;
  const quantity = purchase.cycleRestartQuantity;
  if (!purchase.cycleUnlockBlockId || purchase.unitValue !== 5 || purchase.quantity !== 1 ||
      !Number.isInteger(quantity) || quantity < 1 || quantity > 3 ||
      purchase.paymentQuantity !== quantity || purchase.consolidatedQueue !== true) {
    throw new Error('Quantidade de reinício da fila inicial inválida.');
  }
  return quantity;
}

function getOperationalCashQuantity(state, entry) {
  const purchases = Array.isArray(state.positionPurchases) ? state.positionPurchases : [];
  const reentries = getCycleReentries(state);
  let type = entry.entryType;
  let id = entry.purchaseId;
  let index = entry.purchasePositionIndex;
  const seen = new Set();
  while (type === 'reentry') {
    if (seen.has(id)) {
      throw new HttpError(409, 'Origem circular da posição operacional; revise o histórico.', 'OPERATIONAL_CASH_REVIEW_REQUIRED');
    }
    seen.add(id);
    const source = reentries.find((item) => item.id === id);
    if (!source || source.unitValue !== entry.unitValue) {
      throw new HttpError(409, 'Origem da posição operacional exige revisão.', 'OPERATIONAL_CASH_REVIEW_REQUIRED');
    }
    type = source.sourceType;
    id = source.sourceId;
    index = source.sourcePositionIndex;
  }
  const matches = purchases.filter((purchase) => purchase.id === id);
  const purchase = matches[0];
  if (type !== 'purchase' || matches.length !== 1 || purchase.status !== 'aprovado' ||
      purchase.unitValue !== entry.unitValue || !Number.isSafeInteger(index) ||
      index < 0 || index >= purchaseQueueSlots(purchase)) {
    throw new HttpError(409, 'Origem da posição operacional exige revisão.', 'OPERATIONAL_CASH_REVIEW_REQUIRED');
  }
  return purchase.consolidatedQueue === true || purchase.singleCycleSlot === true
    ? getPurchaseQueueQuantity(purchase) : 1;
}

function getOperationalAmountCents(state, entry) {
  const quantity = getOperationalCashQuantity(state, {
    ...entry,
    entryType: entry.sourceType || entry.entryType,
    purchaseId: entry.sourceId || entry.purchaseId,
    purchasePositionIndex: entry.positionIndex === undefined ? entry.purchasePositionIndex : entry.positionIndex
  });
  const amount = entry.unitValue * quantity * (entry.stage === 'retro' ? 2 : 1) * 100;
  if (!Number.isSafeInteger(amount) || amount < 1) throw new Error('Valor de saída do caixa inválido.');
  return amount;
}

function isLegacyInitialQueuePurchase(state, purchase, repurchased = null) {
  if (purchase.queueOrigin !== undefined || purchase.cycleUnlockBlockId ||
      purchase.source === 'referral_bonus' || purchase.everApproved === true ||
      purchase.referralFirstActivation === true || purchase.balanceCredited !== false ||
      (purchase.quantity > 1 && purchase.consolidatedQueue !== true) ||
      (purchase.cycleApprovals || []).length || (purchase.cycleDepartures || []).length) {
    return false;
  }
  const previousEntries = repurchased || new Set(getCycleReentries(state || {}).map((entry) =>
    JSON.stringify([entry.sourceType, entry.sourceId, entry.sourcePositionIndex])
  ));
  return ![...previousEntries].some((entry) => {
    const [sourceType, sourceId] = JSON.parse(entry);
    return sourceType === 'purchase' && sourceId === purchase.id;
  });
}

function getLegacyManualRetroQuantity(state, entry) {
  if (!entry || entry.unitValue !== 5 || entry.stage3Approved === true ||
      entry.cycleApproved !== false || entry.sourceType !== 'purchase' ||
      entry.sourcePositionIndex !== 0 ||
      isCycleDeleted(state, 'reentry', entry.id, 0, entry.approvedAt)) return null;
  const source = (state.positionPurchases || []).find((purchase) =>
    purchase.id === entry.sourceId && purchase.status === 'aprovado' && purchase.unitValue === 5);
  if (!source) return null;
  const quantity = entry.quantity === undefined ? getPurchaseQueueQuantity(source) : entry.quantity;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 3 ||
      (quantity > 1 && source.consolidatedQueue !== true) ||
      getPurchaseQueueQuantity(source) !== quantity) return null;
  return quantity;
}

function hasTwoSubsequentBuyers(users, ownerEmail, unitValue, approvedAt) {
  const buyers = new Set();
  for (const [storedEmail, user] of Object.entries(users.users)) {
    const email = normalizeEmailAddress(user.email || storedEmail);
    if (email === ownerEmail) continue;
    const purchases = Array.isArray(user.state?.positionPurchases) ? user.state.positionPurchases : [];
    if (purchases.some((purchase) => purchase.status === 'aprovado' &&
        purchase.source !== 'referral_bonus' && purchase.unitValue === unitValue &&
        Number.isSafeInteger(purchase.approvedAt) && purchase.approvedAt > approvedAt)) {
      buyers.add(email);
      if (buyers.size >= 2) return true;
    }
  }
  return false;
}

function buildQueues(users, cycleQueueList = null) {
  const approved = [];
  for (const [storedEmail, user] of Object.entries(users.users)) {
    const email = normalizeEmailAddress(user.email || storedEmail);
    const name = typeof user.name === 'string' && user.name ? user.name : 'Sem nome';
    const purchases = Array.isArray(user.state && user.state.positionPurchases)
      ? user.state.positionPurchases
      : [];
    const reentries = getCycleReentries(user.state || {});
    const deletions = new Set(getCycleDeletions(user.state || {}).map((item) =>
      JSON.stringify([item.sourceType, item.sourceId, item.positionIndex, item.approvedAt])
    ));
    const repurchased = new Set(reentries.map((entry) =>
      JSON.stringify([entry.sourceType, entry.sourceId, entry.sourcePositionIndex])
    ));
    for (const purchase of purchases) {
      if (purchase.status !== 'aprovado' || ![5, 10].includes(purchase.unitValue)) continue;
      if (!Number.isInteger(purchase.quantity) || purchase.quantity < 1) continue;
      if (purchase.cycleApprovals !== undefined &&
          (!Array.isArray(purchase.cycleApprovals) || purchase.cycleApprovals.some((index) =>
            !Number.isInteger(index) || index < 0 || index >= purchaseQueueSlots(purchase)))) {
        throw new Error('Aprovações de posições da compra inválidas.');
      }
      if (purchase.cycleDepartures !== undefined &&
          (!Array.isArray(purchase.cycleDepartures) || purchase.cycleDepartures.some((index) =>
            !Number.isInteger(index) || index < 0 || index >= purchaseQueueSlots(purchase) ||
            !(purchase.cycleApprovals || []).includes(index)))) {
        throw new Error('Saídas de posições da fila inválidas.');
      }
      approved.push({
        email,
        name,
        unitValue: purchase.unitValue,
        quantity: getPurchaseQueueQuantity(purchase),
        queueSlots: purchaseQueueSlots(purchase),
        purchaseId: purchase.id,
        entryType: 'purchase',
        initialQueuePurchase: (purchase.queueOrigin === 'initial' && !purchase.cycleUnlockBlockId ||
          purchase.cycleRestartQueue === true || isLegacyInitialQueuePurchase(user.state, purchase, repurchased)) &&
          purchase.source !== 'referral_bonus',
        consolidatedQueue: purchase.consolidatedQueue === true,
        repurchased,
        cycleApprovals: purchase.cycleApprovals || [],
        cycleDepartures: purchase.cycleDepartures || [],
        balanceCredited: purchase.balanceCredited !== false,
        approvedAt: Number(purchase.approvedAt) || 0,
        deletions,
        order: approved.length
      });
    }
    for (const entry of reentries) {
      const legacyRetroQuantity = entry.manualRetro === true ? null : getLegacyManualRetroQuantity(user.state, entry);
      approved.push({
        email, name, unitValue: entry.unitValue,
        quantity: entry.quantity === undefined ? legacyRetroQuantity || 1 : entry.quantity,
        purchaseId: entry.id, entryType: 'reentry', repurchased,
        cycleApprovals: entry.cycleApproved ? [0] : [],
        sourceType: entry.sourceType, sourceId: entry.sourceId,
        sourcePositionIndex: entry.sourcePositionIndex, stage3Approved: entry.stage3Approved === true,
        manualRetro: entry.manualRetro === true,
        legacyRetroEligible: legacyRetroQuantity !== null,
        balanceCredited: false, approvedAt: entry.approvedAt, order: approved.length, deletions
      });
    }
  }
  approved.sort((a, b) => a.approvedAt - b.approvedAt || a.order - b.order);
  const queues = { 5: [], 10: [] };
  for (const item of approved) {
    const queueSlots = item.entryType === 'reentry' ? 1 : item.queueSlots;
    for (let index = 0; index < queueSlots; index += 1) {
      const list = queues[item.unitValue];
      const deleted = item.deletions.has(JSON.stringify([item.entryType, item.purchaseId, index, item.approvedAt]));
      const departed = item.entryType === 'purchase' ? item.cycleDepartures.includes(index) : item.stage3Approved;
      const entry = {
        position: departed || deleted ? null : list.length + 1,
        name: item.name,
        email: item.email,
        purchasedPositions: item.quantity,
        approvedAt: item.approvedAt,
        purchaseId: item.purchaseId,
        purchasePositionIndex: index,
        entryType: item.entryType,
        cycleApproved: item.balanceCredited || item.cycleApprovals.includes(index),
        repurchaseApproved: item.repurchased.has(JSON.stringify([item.entryType, item.purchaseId, index]))
      };
      if (item.entryType === 'purchase') entry.initialQueuePurchase = item.initialQueuePurchase;
      if (item.consolidatedQueue) {
        entry.consolidatedQueue = true;
        entry.repurchaseReady = hasTwoSubsequentBuyers(users, item.email, item.unitValue, item.approvedAt);
      }
      if (deleted) entry.deleted = true;
      if (item.entryType === 'reentry') {
        entry.sourceType = item.sourceType;
        entry.sourceId = item.sourceId;
        entry.sourcePositionIndex = item.sourcePositionIndex;
        entry.stage3Approved = item.stage3Approved;
        entry.manualRetro = item.manualRetro;
        entry.legacyRetroEligible = item.legacyRetroEligible;
      }
      if (!departed && !deleted) list.push(entry);
      if (cycleQueueList) cycleQueueList[item.unitValue].push(entry);
    }
  }
  return queues;
}

function normalizeEmailAddress(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function isAuthorizedAdministrator(user, email) {
  return Boolean(
    user &&
    user.role === 'admin' &&
    user.adminAccessProvisioned === true &&
    normalizeEmailAddress(user.email || email) === ADMIN_EMAIL
  );
}

function isValidAdminBootstrapPassword(password) {
  return typeof password === 'string' && password.length >= 8 && password.length <= 128;
}

function matchesAdminBootstrapPassword(password, bootstrapPassword) {
  if (!isValidAdminBootstrapPassword(bootstrapPassword) || typeof password !== 'string') return false;
  const provided = Buffer.from(password, 'utf8');
  const expected = Buffer.from(bootstrapPassword, 'utf8');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function hasAuthorizedAdministrator(users) {
  return Object.entries(users.users).some(([email, user]) =>
    isAuthorizedAdministrator(user, email)
  );
}

function synchronizeAdministratorRoles(users) {
  let changed = false;
  for (const [storedEmail, user] of Object.entries(users.users)) {
    const email = normalizeEmailAddress(user.email || storedEmail);
    const canonicalKey = normalizeEmailAddress(storedEmail);
    if (canonicalKey && canonicalKey !== storedEmail && !users.users[canonicalKey]) {
      delete users.users[storedEmail];
      users.users[canonicalKey] = user;
      user.email = email || canonicalKey;
      changed = true;
    }
    if (
      email === ADMIN_EMAIL &&
      (user.adminAccessProvisioned === true || user.adminEmailVerified === true)
    ) {
      if (user.role !== 'admin' || user.adminAccessProvisioned !== true || user.adminEmailVerified !== undefined) {
        user.role = 'admin';
        user.adminAccessProvisioned = true;
        delete user.adminEmailVerified;
        changed = true;
      }
    } else if (user.role === 'admin' && !isAuthorizedAdministrator(user, email)) {
      user.role = 'user';
      changed = true;
    }
  }
  return changed;
}

function backfillPurchaseIds(users) {
  let changed = false;
  for (const [storedEmail, user] of Object.entries(users.users)) {
    const purchases = user && user.state && Array.isArray(user.state.positionPurchases)
      ? user.state.positionPurchases
      : [];
    const emailHex = Buffer.from(normalizeEmailAddress(user.email || storedEmail)).toString('hex').slice(0, 24);
    purchases.forEach((purchase, index) => {
      if (purchase && !purchase.id) {
        purchase.id = `legacy-${emailHex}-${index}`;
        changed = true;
      }
    });
  }
  return changed;
}

function normalizePositionLocks(value) {
  const locks = { 5: false, 10: false };
  if (value && typeof value === 'object') {
    for (const unitValue of [5, 10]) {
      locks[unitValue] = value[unitValue] === true || value[String(unitValue)] === true;
    }
  }
  return locks;
}

function createReferralCode(users) {
  let referralCode;
  do {
    referralCode = randomBytes(6).toString('hex').toUpperCase();
  } while (Object.values(users.users).some((user) => user.referralCode === referralCode));
  return referralCode;
}

function createReferralSlug(users, user) {
  const firstName = String(user.name || '').trim().split(/\s+/)[0];
  const base = firstName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]/g, '').slice(0, 24) || 'amigo';
  const taken = (candidate) => Object.values(users.users).some((existing) =>
    existing.referralSlug === candidate || String(existing.referralCode || '').toLowerCase() === candidate);
  let slug = base;
  for (let attempt = 0; taken(slug); attempt += 1) {
    slug = `${base}${randomInt(10, 10 ** Math.min(2 + Math.floor(attempt / 5), 6))}`;
  }
  return slug;
}

function findReferralEntry(users, ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 128) return null;
  const lowered = ref.toLowerCase();
  return Object.entries(users.users).find(([, user]) => user.referralCode === ref || user.referralSlug === lowered) || null;
}

function maskReferralPart(value) {
  const characters = Array.from(value);
  return characters.slice(0, Math.min(3, Math.floor(characters.length / 2))).join('') + '***';
}

function maskReferral(user) {
  const name = typeof user.name === 'string' ? user.name.trim() : '';
  const email = typeof user.email === 'string' ? user.email.trim() : '';
  const localPart = email.split('@')[0];
  return {
    name: name ? name.split(/\s+/).map(maskReferralPart).join(' ') : '***',
    email: email.includes('@') ? `${maskReferralPart(localPart)}@***` : null
  };
}

function getReferralUsers(users, ownerEmail, owner) {
  const result = [];
  const seenEmails = new Set();
  for (const [email, user] of Object.entries(users.users)) {
    if (email !== ownerEmail && user.referredBy === ownerEmail) {
      result.push({ name: user.name, email });
      seenEmails.add(email);
    }
  }
  for (const referral of Array.isArray(owner.referrals) ? owner.referrals : []) {
    const entry = typeof referral === 'string'
      ? (referral.includes('@') ? { email: referral } : { name: referral })
      : referral;
    if (!entry || typeof entry !== 'object') continue;
    const email = normalizeEmailAddress(entry.email);
    if (email && (email === ownerEmail || seenEmails.has(email))) continue;
    if (email) seenEmails.add(email);
    const stored = email && users.users[email];
    result.push(stored ? { name: stored.name, email } : entry);
  }
  return result;
}

function withoutDeletedUser(users, targetEmail) {
  const remaining = {};
  for (const [email, user] of Object.entries(users)) {
    if (email === targetEmail) continue;
    const clearReferrer = normalizeEmailAddress(user.referredBy) === targetEmail;
    const referrals = Array.isArray(user.referrals)
      ? user.referrals.filter((referral) => {
        const value = typeof referral === 'string' ? referral : referral && referral.email;
        return normalizeEmailAddress(value) !== targetEmail;
      })
      : null;
    const referralsChanged = referrals && referrals.length !== user.referrals.length;
    if (!clearReferrer && !referralsChanged) {
      remaining[email] = user;
      continue;
    }
    remaining[email] = { ...user };
    if (clearReferrer) {
      delete remaining[email].referredBy;
      delete remaining[email].referredByGeneration;
    }
    if (referralsChanged) remaining[email].referrals = referrals;
  }
  return remaining;
}

function getAdminUserOverview(email, user) {
  const state = user.state || createInitialState();
  const deletedPurchaseHistoryIds = new Set(Array.isArray(user.deletedPurchaseHistoryIds)
    ? user.deletedPurchaseHistoryIds : []);
  const positionPurchases = Array.isArray(state.positionPurchases)
    ? state.positionPurchases
      .filter((purchase) =>
        purchase.source !== 'referral_bonus' &&
        [5, 10].includes(purchase.unitValue) &&
        Number.isInteger(purchase.quantity) &&
        purchase.quantity > 0
      )
      .map((purchase) => ({
        id: purchase.id || null,
        date: purchase.date,
        unitValue: purchase.unitValue,
        quantity: purchase.cycleUnlockBlockId ? purchase.paymentQuantity : purchase.quantity,
        totalValue: purchase.unitValue * (purchase.cycleUnlockBlockId ? purchase.paymentQuantity : purchase.quantity),
        status: purchase.status || 'pendente',
        cycleUnlockInvoice: Boolean(purchase.cycleUnlockBlockId),
        adminHistoryDeleted: deletedPurchaseHistoryIds.has(purchase.id)
      }))
    : [];
  const referralCode = user.referralCode || null;

  return {
    name: user.name,
    email: user.email || email,
    role: isAuthorizedAdministrator(user, email) ? 'admin' : 'user',
    phone: user.phone || null,
    cpf: normalizeCpf(user.cpf) || null,
    pixKey: user.pixKey || null,
    purchases: positionPurchases,
    positionSummary: getPositionPurchaseSummary(state),
    needsNextCycle: Boolean(state.needsNextCycle),
    depositLock: getDepositLock(state),
    manualCycleBlock: state.manualCycleBlock || null,
    hasDeletedCycles: getCycleDeletions(state).length > 0,
    queues: user.queues && typeof user.queues === 'object' ? user.queues : { 5: [], 10: [] },
    withdrawals: Array.isArray(user.withdrawals) ? user.withdrawals : [],
    recommitments: Array.isArray(user.recommitments) ? user.recommitments : [],
    referralCode,
    referralLink: user.referralSlug
      ? `/register/${encodeURIComponent(user.referralSlug)}`
      : (referralCode ? `/?ref=${encodeURIComponent(referralCode)}` : null),
    referrals: Array.isArray(user.referrals) ? user.referrals : []
  };
}

function purchaseHistoryCleanupCandidates(user, cutoff, limit) {
  const purchases = user.state && Array.isArray(user.state.positionPurchases)
    ? user.state.positionPurchases : [];
  if (user.deletedPurchaseHistoryIds !== undefined && !Array.isArray(user.deletedPurchaseHistoryIds)) {
    throw new Error('Histórico administrativo inválido.');
  }
  const hidden = new Set(user.deletedPurchaseHistoryIds || []);
  const counts = new Map();
  for (const purchase of purchases) {
    if (purchase && typeof purchase.id === 'string') {
      counts.set(purchase.id, (counts.get(purchase.id) || 0) + 1);
    }
  }
  const candidates = [];
  for (const purchase of purchases) {
    if (!purchase || typeof purchase.id !== 'string' || !purchase.id.trim() || purchase.id.length > 128 ||
        counts.get(purchase.id) !== 1 || hidden.has(purchase.id) ||
        !['aprovado', 'rejeitado'].includes(purchase.status) || purchase.source === 'referral_bonus' ||
        ![5, 10].includes(purchase.unitValue) || !Number.isInteger(purchase.quantity) || purchase.quantity <= 0 ||
        typeof purchase.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(purchase.date)) continue;
    const date = Date.parse(`${purchase.date}T23:59:59.999Z`);
    if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== purchase.date) continue;
    const approvedAt = Number.isSafeInteger(purchase.approvedAt) && purchase.approvedAt > 0
      ? purchase.approvedAt : 0;
    if (Math.max(date, approvedAt) >= cutoff) continue;
    candidates.push(purchase);
    if (candidates.length === limit) break;
  }
  return candidates;
}

function startPosition(state, date = new Date(), amount = 1, unitValue = 5, confirmationId = '', cycleUnlockBlockId = '') {
  const depositLock = getDepositLock(state);
  const manualLock = depositLock.active && depositLock.kind === 'manual';
  if (!Number.isSafeInteger(amount) || amount < 1 || (!manualLock && amount > 3)) {
    throw new HttpError(400, 'Escolha entre 1 e 3 posições por compra.', 'INVALID_POSITION_AMOUNT');
  }
  if (![5, 10].includes(unitValue)) {
    throw new HttpError(400, 'Escolha um plano de R$ 5 ou R$ 10 por posição.', 'INVALID_POSITION_VALUE');
  }
  const dailyPositionCount = getDailyPositionCount(state, date);
  const remainingReais = DAILY_PURCHASE_LIMIT_REAIS - dailyPositionCount;
  const cost = unitValue * amount;
  if (!state.needsNextCycle && !manualLock && cost > remainingReais) {
    const message = remainingReais <= 0
      ? `O limite diário de R$ ${DAILY_PURCHASE_LIMIT_REAIS} acabou. Tente novamente amanhã.`
      : `O limite diário é de R$ ${DAILY_PURCHASE_LIMIT_REAIS}. Restam R$ ${remainingReais} para hoje; esta compra custa R$ ${cost}.`;
    throw new HttpError(429, message, 'DAILY_POSITION_LIMIT');
  }
  if (state.needsNextCycle || manualLock) {
    const required = manualLock ? depositLock : getDepositRequirement(state);
    if (unitValue !== required.unitValue || amount !== required.quantity) {
      throw new HttpError(
        409,
        `Para desbloquear sua conta, solicite o depósito de R$ ${required.amount}, com ${required.quantity} posição(ões) de R$ ${required.unitValue}.`,
        'DEPOSIT_REQUIRED',
        { depositLock: { active: true, ...required } }
      );
    }
  }
  const today = getPositionDay(date);
  const positions = cycleUnlockBlockId ? 1 : amount;
  if (!Array.isArray(state.positionPurchases)) state.positionPurchases = [];
  const positionPurchase = {
    id: confirmationId || `${today}-${randomBytes(6).toString('hex')}`,
    date: today,
    unitValue,
    quantity: positions,
    status: 'pendente'
  };
  if (unitValue === 5) positionPurchase.queueOrigin = depositLock.active ? 'cycle' : 'initial';
  if (cycleUnlockBlockId) {
    positionPurchase.cycleUnlockBlockId = cycleUnlockBlockId;
    positionPurchase.paymentQuantity = amount;
  }
  if (confirmationId) positionPurchase.confirmationId = confirmationId;
  state.positionPurchases.push(positionPurchase);
  let firstPosition;
  for (let index = 0; index < positions; index += 1) {
    const position = createPosition(state, 'initial');
    if (!firstPosition) firstPosition = position;
  }
  return firstPosition;
}

function continueSimulation(state) {
  if (!state.needsNextCycle) {
    throw new HttpError(409, 'Não há etapa pendente para continuar.', 'NO_PENDING_CYCLE');
  }
  const position = createPosition(state, 'initial');
  state.needsNextCycle = false;
  return position;
}

function simulateReturn(state, id) {
  const position = state.positions.find((item) => item.id === id);
  if (!position || position.status !== 'active') {
    throw new HttpError(404, 'Posição ativa não encontrada.', 'POSITION_NOT_FOUND');
  }

  position.status = 'completed';
  position.returnCredits = RETURN_CREDITS;

  if (position.stage === 'initial') {
    state.balance += ENTRY_CREDITS;
    const recycledPosition = createPosition(state, 'recycled');
    return { position, recycledPosition };
  }

  state.balance += RETURN_CREDITS;
  state.needsNextCycle = true;
  return { position, recycledPosition: null };
}

function isValidCpf(value) {
  const digits = normalizeCpf(value);
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;

  const calculateDigit = (partial, initialWeight) => {
    let sum = 0;
    for (let index = 0; index < partial.length; index += 1) {
      sum += Number(partial[index]) * (initialWeight - index);
    }
    const digit = (sum * 10) % 11;
    return digit === 10 ? 0 : digit;
  };

  return calculateDigit(digits.slice(0, 9), 10) === Number(digits[9]) &&
    calculateDigit(digits.slice(0, 10), 11) === Number(digits[10]);
}

function normalizeCpf(value) {
  return typeof value === 'string' ? value.replace(/[.\-\s]/g, '') : '';
}

function getUserCpf(user) {
  const cpf = user.cpf || (user.pixKey && user.pixKey.type === 'cpf' ? user.pixKey.value : '');
  return normalizeCpf(cpf);
}

function isValidPixKey(type, value) {
  if (type === 'random') return /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
  if (type === 'email') return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (type === 'cpf') return isValidCpf(value);
  if (type === 'phone') return isValidBrazilianPhone(value);
  return false;
}

function normalizePixKey(type, value) {
  if (type === 'cpf') return value.replace(/\D/g, '');
  if (type === 'phone') return `+55${normalizeBrazilianPhone(value)}`;
  if (type === 'email' || type === 'random') return value.toLowerCase();
  return value;
}

function normalizeBrazilianPhone(value) {
  const digits = value.replace(/\D/g, '');
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    return digits.slice(2);
  }
  return digits;
}

function isValidBrazilianPhone(value) {
  const digits = normalizeBrazilianPhone(value);
  return /^[1-9]\d[2-9]\d{7,8}$/.test(digits) && !/^(\d)\1+$/.test(digits);
}

async function loadUsers(filePath = USERS_FILE) {
  try {
    const contents = await fs.readFile(filePath, 'utf8');
    const store = JSON.parse(contents);
    if (!store || typeof store.users !== 'object' || Array.isArray(store.users)) {
      throw new Error('Formato de usuários inválido.');
    }
    return store;
  } catch (error) {
    if (error.code === 'ENOENT') return { users: {} };
    throw error;
  }
}

async function saveUsers(store, filePath = USERS_FILE) {
  const temporaryPath = `${filePath}.tmp`;
  await fs.writeFile(temporaryPath, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(temporaryPath, filePath);
}

function validateCashEntry(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Confira os dados do lançamento.', 'INVALID_CASH_ENTRY');
  }
  const amount = typeof body.amount === 'string' ? body.amount.trim() : '';
  const match = /^(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(amount);
  const amountCents = match ? Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) : 0;
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const occurredAt = typeof body.occurredAt === 'string' ? body.occurredAt : '';
  const timestamp = Date.parse(occurredAt);
  if (
    !['entrada', 'saida'].includes(body.type) ||
    !match || amountCents < 1 ||
    !description || description.length > 300 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(occurredAt) ||
    !Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== occurredAt
  ) {
    throw new HttpError(400, 'Confira o tipo, valor, descrição e data do lançamento.', 'INVALID_CASH_ENTRY');
  }
  return {
    id: randomUUID(),
    type: body.type,
    amount_cents: amountCents,
    description,
    occurred_at: occurredAt,
    created_at: new Date().toISOString()
  };
}

function createCycleCashEntry(owner, email, stage, amountCents) {
  if (!Number.isSafeInteger(amountCents) || amountCents < 1) {
    throw new Error('Valor de saída do caixa inválido.');
  }
  const now = new Date().toISOString();
  return {
    id: randomUUID(), type: 'saida', amount_cents: amountCents,
    description: `${stage} — ${owner.name || 'Usuário'} (${email})`.slice(0, 300),
    occurred_at: now, created_at: now
  };
}

function getLocalTenCash(users, entries = users.cashPurchaseEntries || []) {
  const config = users.cashTen;
  if (config === undefined) {
    return { tenSupported: true, tenSeparated: false, tenAutomaticEnabled: false,
      tenEntriesCents: '0', tenExitsCents: '0' };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      typeof config.enabled !== 'boolean' || !Array.isArray(entries) ||
      !Number.isSafeInteger(config.startIndex) || config.startIndex < 0 || config.startIndex > entries.length) {
    throw new Error('Configuração do caixa de R$ 10 inválida.');
  }
  const totals = entries.slice(config.startIndex).reduce((result, entry) => {
    if (entry.cycleUnitValue !== 10) return result;
    if (!Number.isSafeInteger(entry.amount_cents) || entry.amount_cents < 1 ||
        !['entrada', 'saida'].includes(entry.type)) throw new Error('Lançamento do ciclo de R$ 10 inválido.');
    result[entry.type] += BigInt(entry.amount_cents);
    return result;
  }, { entrada: 0n, saida: 0n });
  return { tenSupported: true, tenSeparated: true, tenAutomaticEnabled: config.enabled,
    tenEntriesCents: totals.entrada.toString(), tenExitsCents: totals.saida.toString() };
}

function tagLocalTenCash(users, entry, unitValue) {
  if (users.cashTen !== undefined && unitValue === 10) {
    getLocalTenCash(users);
    entry.cycleUnitValue = 10;
    entry.description = `${entry.description.slice(0, 280)} — Ciclo de R$ 10`;
  }
  return entry;
}

function validateWithdrawal(body) {
  const amount = body && typeof body.amount === 'string' ? body.amount.trim() : '';
  const match = /^(\d{1,3})(?:[.,](\d{1,2}))?$/.exec(amount);
  const amountCents = match ? Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) : 0;
  if (!match || amountCents < 3000 || amountCents > 10000) {
    throw new HttpError(400, 'Informe um valor entre R$ 30,00 e R$ 100,00.', 'INVALID_WITHDRAWAL_AMOUNT');
  }
  if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.requestId)) {
    throw new HttpError(400, 'Identificador da solicitação inválido.', 'INVALID_WITHDRAWAL_ID');
  }
  return { requestId: body.requestId, amountCents };
}

function balanceInCents(balance) {
  if (typeof balance !== 'number' || !Number.isFinite(balance) || balance < 0) {
    throw new Error('Saldo de simulação inválido.');
  }
  const cents = Math.round(balance * 100);
  if (!Number.isSafeInteger(cents) || Math.abs(balance * 100 - cents) > 0.000001) {
    throw new Error('Saldo de simulação inválido.');
  }
  return cents;
}

async function loadCashEntries(filePath) {
  try {
    const entries = JSON.parse(await fs.readFile(filePath, 'utf8'));
    if (!Array.isArray(entries)) throw new Error('Formato de lançamentos do caixa inválido.');
    return entries;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function createSupabaseUserStore({ url, secretKey, fetchImpl = globalThis.fetch }) {
  if (!url && !secretKey) return null;
  if (!url || !secretKey) {
    throw new Error('Configure SUPABASE_URL e SUPABASE_SECRET_KEY juntos.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Este runtime não oferece fetch para conectar ao Supabase.');
  }

  const parsedUrl = new URL(url);
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error('SUPABASE_URL deve usar HTTP ou HTTPS.');
  }
  const restEndpoint = `${url.replace(/\/+$/, '')}/rest/v1`;
  const authHeaders = {
    apikey: secretKey,
    Authorization: `Bearer ${secretKey}`
  };
  let paymentPlanStorageTable = PAYMENT_PLAN_TABLES[0];

  async function request(table, method, query, body, prefer, includeRange = false, signal) {
    const response = await fetchImpl(`${restEndpoint}/${table}${query}`, {
      method,
      headers: {
        ...authHeaders,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(prefer ? { Prefer: prefer } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {})
    });
    if (!response.ok) {
      const responseBody = await response.text();
      const error = new Error(`Supabase ${table} ${method} falhou (HTTP ${response.status}).`);
      error.status = response.status;
      error.responseBody = responseBody;
      try {
        error.code = JSON.parse(responseBody).code;
      } catch {
        error.code = '';
      }
      error.isMissingColumn = /column .* does not exist|could not find the .* column|PGRST204|schema cache/i.test(responseBody);
      const missingColumnMatch = responseBody.match(/column\s+(?:[\w"]+\.)?["']?([a-z_]\w*)["']?\s+does not exist/i) ||
        responseBody.match(/the\s+['"]([^'"]+)['"]\s+column/i);
      error.missingColumn = missingColumnMatch && missingColumnMatch[1];
      error.isCpfConflict = response.status === 409 &&
        responseBody.includes('amigos_usuarios_cpf_unique');
      error.isEmailConflict = response.status === 409 &&
        responseBody.includes('amigos_usuarios_pkey');
      error.isStaleAccount = /Conta excluída ou dados desatualizados|Não é permitido substituir outra geração de conta|Conta sem identificação de geração|Referências de indicação desatualizadas|O link de indicação não está mais disponível/i
        .test(responseBody);
      error.isStaleOperationalCredit = /Credito da fila desatualizado/i.test(responseBody);
      error.isStaleReferral = /O link de indicação não está mais disponível/i.test(responseBody);
      throw error;
    }
    if (response.status === 204) return includeRange ? { data: null, range: null } : null;
    const content = await response.text();
    const data = content ? JSON.parse(content) : null;
    return includeRange ? { data, range: response.headers.get('content-range') } : data;
  }

  function userRow(email, user) {
    return {
      email: normalizeEmailAddress(user.email || email),
      name: typeof user.name === 'string' ? user.name : '',
      cpf: normalizeCpf(user.cpf) || null,
      pix_key: user.pixKey || null,
      user_data: user
    };
  }

  async function writeRows(rows, insertOnly = false) {
    if (rows.length) {
      let rowsToSave = rows;
      while (true) {
        try {
          await request('amigos_usuarios', 'POST', insertOnly ? '' : '?on_conflict=email', rowsToSave,
            insertOnly ? 'return=minimal' : 'resolution=merge-duplicates,return=minimal');
          break;
        } catch (error) {
          const missingColumn = error.missingColumn;
          if (
            !error.isMissingColumn ||
            !missingColumn ||
            ['email', 'user_data'].includes(missingColumn) ||
            !rowsToSave.some((row) => Object.prototype.hasOwnProperty.call(row, missingColumn))
          ) {
            throw error;
          }
          console.error(
            `A tabela amigos_usuarios não possui a coluna ${missingColumn}; tentando sincronizar os dados completos em user_data.`,
            error
          );
          rowsToSave = rowsToSave.map((row) => {
            const compatibleRow = { ...row };
            delete compatibleRow[missingColumn];
            return compatibleRow;
          });
        }
      }
    }
  }

  async function save(store, filePath) {
    await writeRows(Object.entries(store.users).map(([email, user]) => userRow(email, user)));
    await saveUsers(store, filePath);
  }

  async function createUser(email, user) {
    await writeRows([userRow(email, user)], true);
  }

  async function deletePurchaseHistory(email, accountGeneration, purchaseId) {
    const signal = AbortSignal.timeout(10000);
    const rows = await request('amigos_usuarios', 'GET',
      `?email=eq.${encodeURIComponent(email)}&select=user_data`, undefined, undefined, false, signal);
    if (!Array.isArray(rows) || rows.length !== 1 || !rows[0].user_data ||
        typeof rows[0].user_data !== 'object' || Array.isArray(rows[0].user_data)) {
      throw new Error('Conta não encontrada no armazenamento.');
    }
    const current = rows[0].user_data;
    if (current.deletedPurchaseHistoryIds !== undefined && !Array.isArray(current.deletedPurchaseHistoryIds)) {
      throw new Error('Histórico administrativo inválido no armazenamento.');
    }
    const matches = Array.isArray(current.state?.positionPurchases)
      ? current.state.positionPurchases.filter((item) => item && item.id === purchaseId)
      : [];
    if (current.accountGeneration !== accountGeneration || matches.length !== 1 ||
        !['aprovado', 'rejeitado'].includes(matches[0].status) ||
        matches[0].source === 'referral_bonus' || ![5, 10].includes(matches[0].unitValue) ||
        !Number.isInteger(matches[0].quantity) || matches[0].quantity <= 0 ||
        (Array.isArray(current.deletedPurchaseHistoryIds) && current.deletedPurchaseHistoryIds.includes(purchaseId))) {
      throw new HttpError(409, 'O registro foi alterado. Recarregue o painel.', 'PURCHASE_HISTORY_CHANGED');
    }
    const updated = {
      ...current,
      deletedPurchaseHistoryIds: [...(current.deletedPurchaseHistoryIds || []), purchaseId]
    };
    const saved = await request('amigos_usuarios', 'PATCH',
      `?email=eq.${encodeURIComponent(email)}&user_data=eq.${encodeURIComponent(JSON.stringify(current))}&select=email`,
      { user_data: updated }, 'return=representation', false, signal);
    if (!Array.isArray(saved) || saved.length !== 1) {
      throw new HttpError(409, 'O registro foi alterado. Recarregue o painel.', 'PURCHASE_HISTORY_CHANGED');
    }
    return updated.deletedPurchaseHistoryIds;
  }

  async function cleanupPurchaseHistory(email, accountGeneration, purchases, cutoff) {
    return request('rpc/amigos_limpar_historico_compras', 'POST', '', {
      p_email: email,
      p_generation: typeof accountGeneration === 'string' ? accountGeneration.trim() : '',
      p_candidates: purchases,
      p_cutoff: cutoff
    }, undefined, false, AbortSignal.timeout(10000));
  }

  async function claimPurchaseHistoryCleanup(slot, cutoff, groups) {
    return request('rpc/amigos_reservar_lote_historico_compras', 'POST', '', {
      p_slot: slot, p_cutoff: cutoff, p_groups: groups
    }, undefined, false, AbortSignal.timeout(10000));
  }

  async function load(filePath, { migrateLocal = true } = {}) {
    let columns = ['email', 'name', 'cpf', 'pix_key', 'user_data'];
    let rows = [];
    while (true) {
      try {
        const pageSize = 1000;
        rows = [];
        while (true) {
          const page = await request('amigos_usuarios', 'GET',
            `?select=${columns.join(',')}&order=email.asc&limit=${pageSize}&offset=${rows.length}`,
            undefined, 'count=exact', true);
          if (!Array.isArray(page.data)) throw new Error('Resposta inválida do Supabase amigos_usuarios.');
          rows.push(...page.data);
          const countMatch = page.range && /\/(\d+)$/.exec(page.range);
          if (page.range && !countMatch) throw new Error('Contagem inválida do Supabase amigos_usuarios.');
          const total = countMatch ? Number(countMatch[1]) : null;
          if ((total !== null && rows.length >= total) || (total === null && page.data.length < pageSize)) break;
          if (!page.data.length) throw new Error('Paginação incompleta do Supabase amigos_usuarios.');
        }
        break;
      } catch (error) {
        const missingColumn = error.missingColumn;
        if (
          !error.isMissingColumn ||
          !missingColumn ||
          ['email', 'user_data'].includes(missingColumn) ||
          !columns.includes(missingColumn)
        ) {
          throw error;
        }
        console.error(
          `A tabela amigos_usuarios não possui a coluna ${missingColumn}; carregando essa informação de user_data.`,
          error
        );
        columns = columns.filter((column) => column !== missingColumn);
      }
    }
    if (!Array.isArray(rows)) {
      throw new Error('Resposta inválida do Supabase amigos_usuarios.');
    }
    if (rows.length) {
      const users = {};
      for (const row of rows) {
        const email = normalizeEmailAddress(row.email);
        if (!email || !row.user_data || typeof row.user_data !== 'object' || Array.isArray(row.user_data)) {
          throw new Error('Registro inválido na tabela Supabase amigos_usuarios.');
        }
        const user = { ...row.user_data, email };
        if (typeof row.name === 'string') user.name = row.name;
        const cpf = normalizeCpf(row.cpf || user.cpf);
        if (cpf) user.cpf = cpf;
        if (row.pix_key != null) user.pixKey = row.pix_key;
        users[email] = user;
      }
      return { users };
    }

    if (!migrateLocal) return { users: {} };
    const localStore = await loadUsers(filePath);
    if (!Object.keys(localStore.users).length) return localStore;

    const initialized = await request('amigos_configuracoes', 'GET',
      '?setting_name=eq.users_store_initialized&select=setting_value');
    if (!Array.isArray(initialized) || initialized.length > 1 ||
        (initialized.length && (!initialized[0].setting_value || initialized[0].setting_value.initialized !== true))) {
      throw new Error('Configuração de inicialização das contas inválida no Supabase.');
    }
    if (initialized.length) return { users: {} };

    for (const user of Object.values(localStore.users)) {
      if (!user.accountGeneration) user.accountGeneration = randomUUID();
    }
    await save(localStore, filePath);
    return localStore;
  }

  async function loadPaymentPlans(filePath) {
    const availableTables = [];
    const failures = [];
    for (const table of PAYMENT_PLAN_TABLES) {
      try {
        const rows = await request(
          table,
          'GET',
          '?setting_name=eq.payment_plans&select=setting_value'
        );
        if (!Array.isArray(rows) || rows.length > 1) {
          throw new Error(`Resposta inválida do Supabase ${table}.`);
        }
        availableTables.push({
          table,
          paymentPlans: rows.length ? normalizeStoredPaymentPlans(rows[0].setting_value) : null
        });
      } catch (error) {
        failures.push({ table, error });
      }
    }

    const configuredTable = availableTables.find((entry) =>
      entry.paymentPlans && hasConfiguredPaymentPlans(entry.paymentPlans)
    );
    if (configuredTable) {
      paymentPlanStorageTable = configuredTable.table;
      return configuredTable.paymentPlans;
    }
    if (availableTables.length) paymentPlanStorageTable = availableTables[0].table;

    try {
      const localStore = await loadUsers(filePath);
      const localPaymentPlans = normalizeStoredPaymentPlans(localStore.paymentPlans);
      if (hasConfiguredPaymentPlans(localPaymentPlans)) return localPaymentPlans;
    } catch (error) {
      console.error('Falha ao carregar o fallback local das configurações Pix:', error);
    }

    if (failures.length === PAYMENT_PLAN_TABLES.length) {
      console.error(
        'Falha ao carregar configurações Pix do Supabase; usando planos padrão.',
        failures.map(({ table, error }) => ({ table, error }))
      );
    } else if (failures.length) {
      console.warn('Uma tabela de configurações Pix do Supabase está indisponível; usando a fonte disponível.', failures);
    }
    return createDefaultPaymentPlans();
  }

  async function loadAppDownloadUrl() {
    try {
      const rows = await request(
        paymentPlanStorageTable,
        'GET',
        '?setting_name=eq.app_download_url&select=setting_value'
      );
      const value = Array.isArray(rows) && rows[0] ? rows[0].setting_value : '';
      return typeof value === 'string' ? value : (value && value.url) || '';
    } catch (error) {
      console.error('Falha ao carregar o link de download do aplicativo:', error);
      return '';
    }
  }

  async function saveAppDownloadUrl(url) {
    await request(
      paymentPlanStorageTable,
      'POST',
      '?on_conflict=setting_name',
      [{
        setting_name: 'app_download_url',
        setting_value: { url },
        updated_at: new Date().toISOString()
      }],
      'resolution=merge-duplicates,return=minimal'
    );
  }

  async function loadSupportWhatsapp() {
    const rows = await request('amigos_configuracoes', 'GET', '?setting_name=eq.support_whatsapp&select=setting_value');
    if (!Array.isArray(rows) || rows.length > 1) throw new Error('Configuração de WhatsApp inválida no Supabase.');
    if (!rows.length) return '';
    const value = rows[0].setting_value;
    if (!value || typeof value.number !== 'string' || !/^[1-9]\d{7,14}$/.test(value.number)) {
      throw new Error('Número de WhatsApp inválido no Supabase.');
    }
    return value.number;
  }

  async function saveSupportWhatsapp(number) {
    await request('amigos_configuracoes', 'POST', '?on_conflict=setting_name', [{
      setting_name: 'support_whatsapp',
      setting_value: { number },
      updated_at: new Date().toISOString()
    }], 'resolution=merge-duplicates,return=minimal');
  }

  async function loadNewYearCampaignConfig(filePath) {
    const rows = await request('amigos_configuracoes', 'GET',
      '?setting_name=eq.new_year_campaign&select=setting_value');
    if (!Array.isArray(rows) || rows.length > 1) throw new Error('Configuração da campanha inválida no Supabase.');
    if (rows.length) return normalizeNewYearCampaignConfig(rows[0].setting_value);
    const localStore = await loadUsers(filePath);
    return normalizeNewYearCampaignConfig(localStore.newYearCampaign);
  }

  async function saveNewYearCampaignConfig(config) {
    await request('amigos_configuracoes', 'POST', '?on_conflict=setting_name', [{
      setting_name: 'new_year_campaign',
      setting_value: config,
      updated_at: new Date().toISOString()
    }], 'resolution=merge-duplicates,return=minimal');
  }

  async function savePaymentPlans(store) {
    await request(
      paymentPlanStorageTable,
      'POST',
      '?on_conflict=setting_name',
      [{
        setting_name: 'payment_plans',
        setting_value: store.paymentPlans,
        updated_at: new Date().toISOString()
      }],
      'resolution=merge-duplicates,return=minimal'
    );
  }

  async function saveRecommitmentConfig(email, previous, config) {
    return request('rpc/amigos_configurar_recompromisso', 'POST', '', {
      p_email: email, p_previous: previous || null, p_config: config
    });
  }

  async function saveRecommitmentRequest(email, generation, previous, records, config) {
    return request('rpc/amigos_solicitar_recompromisso', 'POST', '', {
      p_email: email, p_generation: generation || null, p_previous: previous,
      p_records: records, p_config: config
    });
  }

  async function decideRecommitment(email, generation, id, decision, entry) {
    return request('rpc/amigos_decidir_recompromisso', 'POST', '', {
      p_email: email, p_generation: generation || null, p_id: id,
      p_decision: decision, p_entry: entry
    });
  }

  async function loadPositionLocks() {
    const rows = await request('amigos_configuracoes', 'GET', '?setting_name=eq.position_locks&select=setting_value');
    return Array.isArray(rows) && rows.length ? rows[0].setting_value : null;
  }

  async function savePositionLocks(locks) {
    await request(
      'amigos_configuracoes',
      'POST',
      '?on_conflict=setting_name',
      [{ setting_name: 'position_locks', setting_value: locks, updated_at: new Date().toISOString() }],
      'resolution=merge-duplicates,return=minimal'
    );
  }

  async function loadWithdrawalLock() {
    const rows = await request('amigos_configuracoes', 'GET', '?setting_name=eq.withdrawal_lock&select=setting_value');
    if (!Array.isArray(rows) || rows.length !== 1 || !rows[0].setting_value ||
        typeof rows[0].setting_value.blocked !== 'boolean') {
      throw new Error('Configuração de saques ausente ou inválida. Execute supabase-bloqueio-geral-saques.sql.');
    }
    return rows[0].setting_value.blocked;
  }

  async function saveWithdrawalLock(blocked) {
    await request('amigos_configuracoes', 'POST', '?on_conflict=setting_name', [{
      setting_name: 'withdrawal_lock', setting_value: { blocked }, updated_at: new Date().toISOString()
    }], 'resolution=merge-duplicates,return=minimal');
  }

  async function loadCash() {
    const [rows, totals, settings] = await Promise.all([
      request('amigos_caixa', 'GET',
        '?select=id,type,amount_cents,description,occurred_at,created_at&order=created_at.desc,id.desc&limit=100'),
      request('rpc/amigos_caixa_resumo', 'POST', '', {}),
      request('amigos_caixa_configuracao', 'GET', '?id=eq.true&select=automatico')
    ]);
    if (!Array.isArray(rows)) throw new Error('Resposta inválida do Supabase amigos_caixa.');
    if (!totals || typeof totals.totalEntriesCents !== 'string' || !/^\d+$/.test(totals.totalEntriesCents) ||
        typeof totals.totalExitsCents !== 'string' || !/^\d+$/.test(totals.totalExitsCents) ||
        !Array.isArray(settings) || settings.length !== 1 || typeof settings[0].automatico !== 'boolean') {
      throw new Error('Totais ou configuração do caixa inválidos.');
    }
    const tenSupported = Object.hasOwn(totals, 'tenSeparated');
    if (tenSupported && (typeof totals.tenSeparated !== 'boolean' ||
        typeof totals.tenAutomaticEnabled !== 'boolean' ||
        typeof totals.tenEntriesCents !== 'string' || !/^\d+$/.test(totals.tenEntriesCents) ||
        typeof totals.tenExitsCents !== 'string' || !/^\d+$/.test(totals.tenExitsCents))) {
      throw new Error('Configuração ou totais do caixa de R$ 10 inválidos.');
    }
    return { entries: rows, ...totals, automaticEnabled: settings[0].automatico,
      tenSupported, tenSeparated: tenSupported && totals.tenSeparated,
      tenAutomaticEnabled: tenSupported && totals.tenAutomaticEnabled,
      tenEntriesCents: tenSupported ? totals.tenEntriesCents : '0',
      tenExitsCents: tenSupported ? totals.tenExitsCents : '0' };
  }

  async function saveCash(entry) {
    await request('amigos_caixa', 'POST', '', [entry], 'return=minimal');
  }

  async function setCashAutomatic(enabled) {
    const rows = await request('amigos_caixa_configuracao', 'PATCH', '?id=eq.true&select=automatico',
      { automatico: enabled }, 'return=representation');
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].automatico !== enabled) {
      throw new Error('Configuração do caixa não foi salva.');
    }
  }

  async function resetTestData() {
    return request('rpc/amigos_zerar_testes', 'POST', '', {});
  }

  async function approvePurchase(email, purchaseId, previousStatus, previousBalance, balance, approvedAt, entry) {
    return request('rpc/amigos_aprovar_compra_desbloquear', 'POST', '', {
      p_email: email,
      p_purchase_id: purchaseId,
      p_previous_status: previousStatus,
      p_previous_balance: previousBalance === undefined ? null : previousBalance,
      p_new_balance: balance,
      p_approved_at: approvedAt,
      p_entry: entry
    });
  }

  async function getReferralBonus() {
    const rows = await request('amigos_configuracoes', 'GET', '?setting_name=eq.referral_bonus&select=setting_value');
    if (!Array.isArray(rows) || rows.length !== 1 ||
        !rows[0].setting_value || typeof rows[0].setting_value.enabled !== 'boolean') {
      throw new Error('Configuração do bônus de indicação inválida no Supabase.');
    }
    return rows[0].setting_value.enabled;
  }

  async function setReferralBonus(enabled) {
    const result = await request('rpc/amigos_configurar_bonus_indicacao', 'POST', '', { p_enabled: enabled });
    if (!result || result.enabled !== enabled) throw new Error('Configuração do bônus não foi salva.');
  }

  async function approveReferredPurchase(email, purchaseId, previousStatus, previousBalance, balance, approvedAt, entry, bonusId) {
    return request('rpc/amigos_aprovar_compra_com_indicacao', 'POST', '', {
      p_email: email, p_purchase_id: purchaseId, p_previous_status: previousStatus,
      p_previous_balance: previousBalance === undefined ? null : previousBalance,
      p_new_balance: balance, p_approved_at: approvedAt, p_entry: entry, p_bonus_id: bonusId
    });
  }

  async function setTenCashAutomatic(enabled) {
    const result = await request('rpc/amigos_configurar_caixa_dez', 'POST', '', { p_enabled: enabled });
    if (!result || result.tenSeparated !== true || result.tenAutomaticEnabled !== enabled) {
      throw new Error('Configuração do caixa de R$ 10 não foi salva.');
    }
  }

  async function processCashStep(position, plan, cycle = null, manual = false) {
    const rpc = cycle === 10 ? 'rpc/amigos_caixa_dez_passo_v2'
      : cycle === null ? 'rpc/amigos_caixa_automatico_passo' : 'rpc/amigos_caixa_separado_passo';
    return request(rpc, 'POST', '', {
      p_email: position.email, p_type: position.entryType, p_id: position.purchaseId,
      p_index: position.purchasePositionIndex, p_time: position.approvedAt,
      p_plan_table: paymentPlanStorageTable, p_plan: plan || null,
      ...(cycle === 10 ? { p_manual: manual } : cycle === null ? {} : { p_cycle: cycle })
    });
  }

  async function checkConsolidatedQueueFeature() {
    const result = await request('rpc/amigos_regra_compra_consolidada', 'POST', '', {});
    if (result !== true) throw new Error('Migração da fila consolidada não encontrada.');
  }

  async function checkConsolidatedQueueMigration() {
    await checkConsolidatedQueueFeature();
    const stage3 = await request('rpc/amigos_regra_etapa3_checkout', 'POST', '', {});
    if (stage3 !== true) throw new Error('Migração da etapa 3 não encontrada.');
  }

  async function checkManualCycleRestartMigration() {
    const result = await request('rpc/amigos_regra_fila_reiniciada', 'POST', '', {});
    if (result !== true) throw new Error('Migração do reinício da fila inicial não encontrada.');
  }

  async function confirmInitialQueuePurchase(email, purchaseId) {
    return request('rpc/amigos_confirmar_fila_inicial', 'POST', '', {
      p_email: email, p_purchase_id: purchaseId
    });
  }

  async function listOperationalQueue() {
    return request('rpc/amigos_fila_operacional_listar', 'POST', '', {});
  }

  async function moveOperationalQueue(id, revision, stage, amountCents) {
    return request('rpc/amigos_fila_operacional_mover_com_repasse', 'POST', '', {
      p_id: id, p_revision: revision, p_stage: stage, p_expected_amount_cents: amountCents
    });
  }

  async function deferOperationalQueue(id, revision) {
    return request('rpc/amigos_fila_operacional_adiar', 'POST', '', {
      p_id: id, p_revision: revision
    });
  }

  async function loadCurrentCheckoutPlans() {
    const rows = await request(paymentPlanStorageTable, 'GET', '?setting_name=eq.payment_plans&select=setting_value');
    if (!Array.isArray(rows) || rows.length > 1) throw new Error('Configuração Pix inválida.');
    return rows.length ? normalizeStoredPaymentPlans(rows[0].setting_value) : createDefaultPaymentPlans();
  }

  async function retroCheckout(id, revision, email, generation, submit, quantity, checkoutUrl) {
    return request('rpc/amigos_retro_checkout_enviar', 'POST', '', {
      p_id: id, p_revision: revision, p_email: email, p_generation: generation,
      p_submit: submit, p_quantity: quantity, p_plan_table: paymentPlanStorageTable, p_checkout_url: checkoutUrl
    });
  }

  async function listRetroCheckoutSubmissions() {
    return request('rpc/amigos_retro_checkout_envios_ativos', 'POST', '', {});
  }

  async function approveManualRetro(rpc, params) {
    try {
      const ready = await request('rpc/amigos_regra_retro_manual', 'POST', '', {});
      if (ready !== true) throw new Error('Migração da retroalimentação manual não encontrada.');
      if (rpc === 'amigos_aprovar_retro_manual') {
        const checkoutReady = await request('rpc/amigos_regra_retro_checkout_manual', 'POST', '', {});
        if (checkoutReady !== true) throw new Error('Migração do checkout manual não encontrada.');
      }
    } catch (error) {
      error.manualRetroPreflight = true;
      throw error;
    }
    return request(`rpc/${rpc}`, 'POST', '', params);
  }

  async function approveManualCycleRestart(rpc, params) {
    try {
      await checkManualCycleRestartMigration();
    } catch (error) {
      error.manualCycleRestartPreflight = true;
      throw error;
    }
    return approveManualRetro(rpc, params);
  }

  async function processConsolidatedStage3(email, entry, blockId, plan) {
    return request('rpc/amigos_etapa3_consolidada_automatica', 'POST', '', {
      p_email: email, p_entry_id: entry.id, p_approved_at: entry.approvedAt,
      p_block_id: blockId, p_plan_table: paymentPlanStorageTable, p_plan: plan
    });
  }

  async function setManualCycleBlock(email, block) {
    return request('rpc/amigos_atualizar_bloqueio_ciclo', 'POST', '', {
      p_email: email,
      p_block: block
    });
  }

  async function deleteCyclePosition(email, position) {
    return request('rpc/amigos_excluir_posicao_ciclo', 'POST', '', {
      p_email: email,
      p_source_type: position.sourceType,
      p_source_id: position.sourceId,
      p_position_index: position.positionIndex,
      p_approved_at: position.approvedAt
    });
  }

  async function registerWithdrawal(email, previousBalance, pixKey, withdrawal) {
    return request('rpc/amigos_solicitar_saque_com_bloqueio_geral', 'POST', '', {
      p_email: email,
      p_previous_balance: previousBalance,
      p_pix_key: pixKey,
      p_withdrawal: withdrawal
    });
  }

  async function deleteUser(email, generation) {
    const result = await request('rpc/amigos_excluir_conta', 'POST', '', {
      p_email: email, p_generation: generation
    });
    if (!result || typeof result.deleted !== 'boolean') {
      const error = new Error('Resposta inválida da exclusão da conta no Supabase.');
      error.status = 500;
      throw error;
    }
    if (!result.deleted) {
      const error = new Error('O Supabase não confirmou a exclusão da conta.');
      error.status = 409;
      error.code = 'USER_DELETE_NOT_CONFIRMED';
      throw error;
    }
  }

  async function deleteWithdrawal(email, withdrawalId) {
    return request('rpc/amigos_excluir_saque', 'POST', '', { p_email: email, p_id: withdrawalId });
  }

  async function decideWithdrawal(email, withdrawalId, decision, entry, processedAt) {
    return request('rpc/amigos_decidir_saque', 'POST', '', {
      p_email: email,
      p_id: withdrawalId,
      p_decision: decision,
      p_entry: entry,
      p_processed_at: processedAt
    });
  }

  return { load, save, createUser, deletePurchaseHistory, cleanupPurchaseHistory, claimPurchaseHistoryCleanup, loadPaymentPlans, savePaymentPlans, loadPositionLocks, savePositionLocks, loadWithdrawalLock, saveWithdrawalLock, loadAppDownloadUrl, saveAppDownloadUrl, loadSupportWhatsapp, saveSupportWhatsapp, loadNewYearCampaignConfig, saveNewYearCampaignConfig, saveRecommitmentConfig, saveRecommitmentRequest, decideRecommitment, loadCash, saveCash, setCashAutomatic, setTenCashAutomatic, resetTestData, approvePurchase, getReferralBonus, setReferralBonus, approveReferredPurchase, processCashStep, checkConsolidatedQueueFeature, checkConsolidatedQueueMigration, checkManualCycleRestartMigration, confirmInitialQueuePurchase, listOperationalQueue, moveOperationalQueue, deferOperationalQueue, loadCurrentCheckoutPlans, retroCheckout, listRetroCheckoutSubmissions, approveManualRetro, approveManualCycleRestart, processConsolidatedStage3, setManualCycleBlock, deleteCyclePosition, registerWithdrawal, decideWithdrawal, deleteWithdrawal, deleteUser };
}

function createRecoveryEmailSender(env = process.env) {
  const configKeys = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
  if (!configKeys.some((key) => env[key])) return null;

  const host = env.SMTP_HOST;
  const username = env.SMTP_USER;
  const password = env.SMTP_PASS;
  const from = env.SMTP_FROM || username;
  const port = env.SMTP_PORT ? Number(env.SMTP_PORT) : 587;
  const ssl = env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : port === 465;
  const tls = env.SMTP_TLS ? env.SMTP_TLS === 'true' : port !== 465;
  if (!host || !from || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Configuração SMTP inválida. Defina SMTP_HOST, uma origem SMTP_FROM e uma porta válida.');
  }
  if (Boolean(username) !== Boolean(password)) {
    throw new Error('Defina SMTP_USER e SMTP_PASS juntos, ou deixe ambos vazios.');
  }
  if (ssl && tls) {
    throw new Error('SMTP_SECURE e SMTP_TLS não podem estar ativos ao mesmo tempo.');
  }

  const client = new SMTPClient({
    host,
    port,
    ssl,
    tls,
    ...(username ? { user: username, password } : {})
  });
  return (email, code) => client.sendAsync({
    from,
    to: email,
    subject: 'Código para redefinir sua senha',
    text: `Seu código para redefinir a senha é ${code}. Ele expira em 10 minutos. Se você não solicitou esta alteração, ignore este e-mail.`
  });
}

function readSession(request, sessions) {
  const cookie = request.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)sid=([a-f0-9]{64})(?:;|$)/);
  return match ? sessions.get(match[1]) : null;
}

function setSession(response, request, sessions, email, rememberMe = false) {
  const id = randomBytes(32).toString('hex');
  sessions.set(id, email);
  const secure = request.socket.encrypted ? '; Secure' : '';
  response.setHeader('Set-Cookie', `sid=${id}; HttpOnly; SameSite=Lax; Path=/${rememberMe ? '; Max-Age=2592000' : ''}${secure}`);
}

function clearSession(request, response, sessions) {
  const cookie = request.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)sid=([a-f0-9]{64})(?:;|$)/);
  if (match) sessions.delete(match[1]);
  const secure = request.socket.encrypted ? '; Secure' : '';
  response.setHeader('Set-Cookie', `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(data));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 200_000) {
        reject(new HttpError(413, 'Requisição muito grande.', 'BODY_TOO_LARGE'));
        request.destroy();
      }
    });
    request.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new HttpError(400, 'JSON inválido.', 'INVALID_JSON'));
      }
    });
    request.on('error', reject);
  });
}

function createServer(options = {}) {
  const usersFilePath = options.usersFilePath || USERS_FILE;
  const cleanupInterval = Number(options.purchaseHistoryCleanupIntervalMinutes ??
    process.env.PURCHASE_HISTORY_CLEANUP_INTERVAL_MINUTES ?? 60);
  const cleanupRetention = Number(options.purchaseHistoryRetentionDays ??
    process.env.PURCHASE_HISTORY_RETENTION_DAYS ?? 30);
  const cleanupKey = options.purchaseHistoryCleanupKey ?? process.env.PURCHASE_HISTORY_CLEANUP_KEY ?? '';
  if (![30, 60].includes(cleanupInterval)) {
    throw new Error('PURCHASE_HISTORY_CLEANUP_INTERVAL_MINUTES deve ser 30 ou 60.');
  }
  if (!Number.isSafeInteger(cleanupRetention) || cleanupRetention < 1 || cleanupRetention > 3650) {
    throw new Error('PURCHASE_HISTORY_RETENTION_DAYS deve estar entre 1 e 3650.');
  }
  if (typeof cleanupKey !== 'string' || (cleanupKey && cleanupKey.length < 32)) {
    throw new Error('PURCHASE_HISTORY_CLEANUP_KEY deve ter pelo menos 32 caracteres.');
  }
  const cleanupNow = typeof options.purchaseHistoryCleanupNow === 'function'
    ? options.purchaseHistoryCleanupNow : Date.now;
  const simulationSetting = Object.prototype.hasOwnProperty.call(options, 'simulationEnabled')
    ? options.simulationEnabled : process.env.AMIGOS_SIMULATION_MODE;
  if (simulationSetting !== undefined && simulationSetting !== true && simulationSetting !== false &&
      simulationSetting !== 'true' && simulationSetting !== 'false') {
    throw new Error('Configuração AMIGOS_SIMULATION_MODE inválida; use true ou false.');
  }
  const simulationEnabled = simulationSetting === true || simulationSetting === 'true';
  function requireSimulationMode() {
    if (!simulationEnabled) {
      throw new HttpError(403, 'Recurso exclusivo de simulação, desativado neste servidor.', 'SIMULATION_DISABLED');
    }
  }
  const recommitmentNow = typeof options.recommitmentNow === 'function' ? options.recommitmentNow : Date.now;
  const cashFilePath = options.cashFilePath || path.join(path.dirname(usersFilePath), 'caixa.json');
  const supabaseStore = options.supabaseEnabled === false
    ? null
    : createSupabaseUserStore({
      url: Object.prototype.hasOwnProperty.call(options, 'supabaseUrl')
        ? options.supabaseUrl
        : process.env.SUPABASE_URL,
      secretKey: Object.prototype.hasOwnProperty.call(options, 'supabaseSecretKey')
        ? options.supabaseSecretKey
        : process.env.SUPABASE_SECRET_KEY,
      fetchImpl: options.fetchImpl
    });
  const writeUsers = async (users) => {
    if (!supabaseStore) return saveUsers(users, usersFilePath);
    try {
      return await supabaseStore.save(users, usersFilePath);
    } catch (error) {
      if (error.isStaleOperationalCredit) {
        throw new HttpError(503, 'O saldo da fila foi atualizado por outro servidor. Reinicie este servidor para sincronizar antes de continuar.', 'OPERATIONAL_CREDIT_CACHE_STALE');
      }
      if (error.isStaleAccount) {
        try {
          const current = await supabaseStore.load(usersFilePath, { migrateLocal: false });
          synchronizeCachedUsers(users, current);
          await saveUsers(users, usersFilePath);
        } catch (syncError) {
          console.error('Falha ao sincronizar contas desatualizadas:', syncError);
        }
      }
      throw error;
    }
  };
  let pendingStoreWrite = Promise.resolve();
  let uncertainSupabaseMutation = false;
  let uncertainQueueMove = null;
  let uncertainRecommitmentConfig = false;
  function supabaseResetHint(error) {
    if (!error || !error.status) return '';
    if (error.status === 404) return ' Função amigos_zerar_testes não encontrada: execute supabase-zerar-testes.sql no Supabase.';
    let detail = '';
    try { detail = JSON.parse(error.responseBody).message || ''; } catch { /* sem detalhe */ }
    return ` Detalhe do Supabase: ${String(detail).slice(0, 200) || `HTTP ${error.status}`}.`;
  }
  function markUncertainSupabaseMutation(error) {
    if (!error.status || error.status >= 500) uncertainSupabaseMutation = true;
  }
  function isRetroReserveConflict(error) {
    if (!error || error.status !== 400 || !error.responseBody) return false;
    try {
      return JSON.parse(error.responseBody).message === 'A saída consumiria a reserva da retroalimentação';
    } catch {
      return false;
    }
  }
  function withStoreWrite(operation, recoveryKey = null) {
    const result = pendingStoreWrite.then(() => {
      if (uncertainSupabaseMutation && (!recoveryKey || recoveryKey !== uncertainQueueMove)) {
        throw new HttpError(503, 'Resultado de operação financeira incerto. Reinicie o servidor para sincronizar o Supabase.', 'FINANCIAL_STATE_UNCERTAIN');
      }
      return operation();
    });
    pendingStoreWrite = result.then(() => undefined, () => undefined);
    return result;
  }
  const persistUsers = (users) => withStoreWrite(() => writeUsers(users));
  async function saveLocalOperationalQueue(users, state) {
    const previous = users.operationalQueue;
    users.operationalQueue = state;
    try {
      await saveUsers(users, usersFilePath);
    } catch (error) {
      if (previous === undefined) delete users.operationalQueue;
      else users.operationalQueue = previous;
      throw error;
    }
  }
  async function getOperationalQueue(users) {
    let rows;
    if (supabaseStore) {
      try {
        rows = await supabaseStore.listOperationalQueue();
      } catch (error) {
        console.error('Falha ao carregar a fila operacional:', error);
        if (error.status === 404) {
          throw new HttpError(503, 'Fila operacional indisponível. Revise e aplique a migração supabase-fila-operacional.sql.', 'OPERATIONAL_QUEUE_UNAVAILABLE');
        }
        throw error;
      }
    } else {
      const current = syncQueueMovements(users, buildQueues(users));
      if (current.changed) await saveLocalOperationalQueue(users, current.state);
      rows = current.entries.map((entry) => ({
        id: entry.id, email: entry.email, name: entry.name, unitValue: entry.unitValue,
        sourceType: entry.entryType, sourceId: entry.purchaseId,
        positionIndex: entry.purchasePositionIndex, approvedAt: entry.approvedAt,
        purchasedPositions: entry.purchasedPositions,
        blocked: getDepositLock(users.users[entry.email]?.state).active,
        stage: entry.stage, order: entry.order, revision: entry.revision
      }));
    }
    if (!Array.isArray(rows) || rows.some((entry) => !entry ||
        typeof entry.id !== 'string' || !entry.id || typeof entry.email !== 'string' ||
        typeof entry.name !== 'string' || ![5, 10].includes(entry.unitValue) ||
        !['purchase', 'reentry'].includes(entry.sourceType) ||
        typeof entry.sourceId !== 'string' || !entry.sourceId ||
        !Number.isSafeInteger(entry.positionIndex) || entry.positionIndex < 0 ||
        !Number.isSafeInteger(entry.approvedAt) || entry.approvedAt < 0 ||
        !Number.isSafeInteger(entry.purchasedPositions) || entry.purchasedPositions < 1 ||
        typeof entry.blocked !== 'boolean' || !['initial', 'retro'].includes(entry.stage) ||
        !Number.isSafeInteger(entry.order) || entry.order < 1 ||
        !Number.isSafeInteger(entry.revision) || entry.revision < 0)) {
      throw new Error('Resposta inválida da fila operacional.');
    }
    if (new Set(rows.map((entry) => entry.id)).size !== rows.length ||
        new Set(rows.map((entry) => entry.order)).size !== rows.length) {
      throw new Error('Posições duplicadas na fila operacional.');
    }
    const retroHeads = new Set();
    return rows.sort((a, b) => a.order - b.order).map((entry) => {
      if (entry.stage !== 'retro') return entry;
      const blocked = !retroHeads.has(entry.unitValue);
      retroHeads.add(entry.unitValue);
      return { ...entry, blocked };
    });
  }
  async function isWithdrawalBlocked(users, email) {
    return (await getOperationalQueue(users)).some((entry) =>
      entry.stage === 'retro' && entry.blocked && entry.email === email);
  }
  async function getGlobalWithdrawalLock(users) {
    try {
      if (supabaseStore) return await supabaseStore.loadWithdrawalLock();
      if (users.withdrawalLock === undefined) return false;
      if (typeof users.withdrawalLock !== 'boolean') throw new Error('Configuração local de saques inválida.');
      return users.withdrawalLock;
    } catch (error) {
      console.error('Falha ao consultar o bloqueio geral de saques:', error);
      throw new HttpError(503, 'Não foi possível verificar o bloqueio de saques. Tente novamente.', 'WITHDRAWAL_LOCK_STORAGE_FAILED');
    }
  }
  async function getRetroCheckoutSubmissions(users, queue) {
    const submissions = supabaseStore ? await supabaseStore.listRetroCheckoutSubmissions()
      : (users.retroCheckoutSubmissions === undefined ? [] : users.retroCheckoutSubmissions);
    if (!Array.isArray(submissions) || submissions.some((item) => !item ||
        typeof item.id !== 'string' || !Number.isSafeInteger(item.revision) || item.revision < 0 ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 3)) {
      throw new Error('Envios de checkout inválidos.');
    }
    return submissions.filter((item) => queue.some((entry) =>
      entry.id === item.id && entry.revision === item.revision && entry.stage === 'retro'));
  }
  const writePaymentPlans = (users) => supabaseStore
    ? supabaseStore.savePaymentPlans(users, usersFilePath)
    : saveUsers(users, usersFilePath);
  const configuredAdminBootstrapPassword = Object.prototype.hasOwnProperty.call(options, 'adminBootstrapPassword')
    ? options.adminBootstrapPassword
    : process.env.ADMIN_BOOTSTRAP_PASSWORD || '';
  if (
    typeof configuredAdminBootstrapPassword === 'string' &&
    configuredAdminBootstrapPassword !== '' &&
    !isValidAdminBootstrapPassword(configuredAdminBootstrapPassword)
  ) {
    throw new Error('ADMIN_BOOTSTRAP_PASSWORD deve ter entre 8 e 128 caracteres.');
  }
  let adminBootstrapPassword = typeof configuredAdminBootstrapPassword === 'string'
    ? configuredAdminBootstrapPassword
    : '';
  const authenticatedSessions = new Map();
  const queueEventClients = new Set();
  const accountEventClients = new Set();
  const registeringCpfs = new Set();
  const pendingLocalUserDeletions = new Set();
  const recoveryRequests = new Map();
  const manualResetCooldown = new Map();
  const manualResetIpHits = new Map();
  const MANUAL_RESET_TTL_MS = 30 * 60 * 1000;
  const MANUAL_RESET_IP_WINDOW_MS = 10 * 60 * 1000;
  const MANUAL_RESET_IP_LIMIT = 10;
  const manualResetsPath = path.join(path.dirname(usersFilePath), `${path.basename(usersFilePath, '.json')}.password-resets.json`);
  async function loadManualResets() {
    try {
      const parsed = JSON.parse(await fs.readFile(manualResetsPath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  async function saveManualResets(resets) {
    const tmp = `${manualResetsPath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(resets.slice(-500), null, 2));
    await fs.rename(tmp, manualResetsPath);
  }
  function createManualReset(userEmail, user, now) {
    return {
      id: randomUUID(),
      email: userEmail,
      contact: typeof user.phone === 'string' ? user.phone : '',
      code: String(randomInt(0, 1_000_000)).padStart(6, '0'),
      status: 'pendente',
      attempts: 0,
      createdAt: now,
      expiresAt: now + MANUAL_RESET_TTL_MS
    };
  }
  async function loadCurrentUsers(users) {
    if (!supabaseStore) return users;
    try {
      return await supabaseStore.load(usersFilePath, { migrateLocal: false });
    } catch (error) {
      console.error('Falha ao consultar as contas atuais no Supabase:', error);
      throw new HttpError(503, 'Não foi possível consultar as contas no Supabase. Tente novamente.', 'USER_STORE_UNAVAILABLE');
    }
  }
  function clearDeletedAccountSessions(targetEmail) {
    recoveryRequests.delete(targetEmail);
    for (const [sessionId, sessionEmail] of authenticatedSessions) {
      if (sessionEmail === targetEmail) authenticatedSessions.delete(sessionId);
    }
    for (const clients of [queueEventClients, accountEventClients]) {
      for (const client of clients) {
        if (!readSession(client.request, authenticatedSessions)) client.response.end();
      }
    }
  }
  function synchronizeCachedUsers(users, current) {
    for (const [email, user] of Object.entries(users.users)) {
      const stored = current.users[email];
      if (!stored || stored.accountGeneration !== user.accountGeneration) {
        clearDeletedAccountSessions(email);
        if (stored) users.users[email] = stored;
        else delete users.users[email];
      } else {
        for (const field of ['referredBy', 'referredByGeneration', 'referrals']) {
          if (Object.hasOwn(stored, field)) user[field] = structuredClone(stored[field]);
          else delete user[field];
        }
      }
    }
  }
  let adminRegistrationInProgress = false;
  const sendRecoveryEmail = Object.prototype.hasOwnProperty.call(options, 'sendRecoveryEmail')
    ? options.sendRecoveryEmail
    : createRecoveryEmailSender();
  let positionLocks = normalizePositionLocks(null);
  const loadPersistentUsers = supabaseStore
    ? supabaseStore.load(usersFilePath)
    : loadUsers(usersFilePath);
  const usersPromise = loadPersistentUsers
    .then(async (users) => {
      users.paymentPlans = supabaseStore
        ? await supabaseStore.loadPaymentPlans(usersFilePath)
        : normalizeStoredPaymentPlans(users.paymentPlans);
      users.newYearCampaign = supabaseStore
        ? await supabaseStore.loadNewYearCampaignConfig(usersFilePath).catch((error) => {
          console.error('Falha ao carregar a configuração da campanha; usando a cópia local:', error);
          return normalizeNewYearCampaignConfig(users.newYearCampaign);
        })
        : normalizeNewYearCampaignConfig(users.newYearCampaign);
      if (supabaseStore) users.appDownloadUrl = await supabaseStore.loadAppDownloadUrl();
      else if (typeof users.appDownloadUrl !== 'string') users.appDownloadUrl = '';
      positionLocks = normalizePositionLocks(supabaseStore
        ? await supabaseStore.loadPositionLocks().catch((error) => {
          console.error('Falha ao carregar bloqueios de posições:', error);
          return null;
        })
        : users.positionLocks);
      const idsBackfilled = backfillPurchaseIds(users);
      if (synchronizeAdministratorRoles(users) || idsBackfilled) {
        await persistUsers(users);
      }
      return users;
    })
    .then((users) => ({ users }), (error) => {
      console.error('Falha ao inicializar o armazenamento de contas:', error);
      return { error };
    });

  let purchaseHistoryCleanupTask = null;
  function runPurchaseHistoryCleanup() {
    if (purchaseHistoryCleanupTask) return purchaseHistoryCleanupTask;
    purchaseHistoryCleanupTask = (async () => {
      const loaded = await usersPromise;
      if (loaded.error) throw new Error('Armazenamento de contas indisponível.');
      const users = loaded.users;
      const now = cleanupNow();
      if (!Number.isSafeInteger(now) || now < 0) throw new Error('Horário de limpeza inválido.');
      const cutoff = now - cleanupRetention * 24 * 60 * 60 * 1000;
      const slot = `${cleanupInterval}:${Math.floor(now / (cleanupInterval * 60 * 1000))}`;
      let hidden = 0;
      let busy = 0;
      if (!supabaseStore) {
        hidden = await withStoreWrite(async () => {
          if (users.purchaseHistoryCleanupSlot === slot) return 0;
          if (users.purchaseHistoryCleanupSlot !== undefined && typeof users.purchaseHistoryCleanupSlot !== 'string') {
            throw new Error('Controle da limpeza do histórico inválido.');
          }
          const previousSlot = users.purchaseHistoryCleanupSlot;
          const previous = [];
          let count = 0;
          try {
            for (const owner of Object.values(users.users)) {
              if (count >= PURCHASE_HISTORY_CLEANUP_BATCH_SIZE) break;
              const candidates = purchaseHistoryCleanupCandidates(owner, cutoff, PURCHASE_HISTORY_CLEANUP_BATCH_SIZE - count);
              if (!candidates.length) continue;
              previous.push([owner, owner.deletedPurchaseHistoryIds]);
              owner.deletedPurchaseHistoryIds = [...(owner.deletedPurchaseHistoryIds || []),
                ...candidates.map((purchase) => purchase.id)];
              count += candidates.length;
            }
            users.purchaseHistoryCleanupSlot = slot;
            await saveUsers(users, usersFilePath);
          } catch (error) {
            for (const [owner, deletedIds] of previous) {
              if (deletedIds === undefined) delete owner.deletedPurchaseHistoryIds;
              else owner.deletedPurchaseHistoryIds = deletedIds;
            }
            if (previousSlot === undefined) delete users.purchaseHistoryCleanupSlot;
            else users.purchaseHistoryCleanupSlot = previousSlot;
            throw error;
          }
          return count;
        });
      } else {
        const plan = await withStoreWrite(async () => {
          const groups = [];
          let count = 0;
          for (const [email, owner] of Object.entries(users.users)) {
            if (count >= PURCHASE_HISTORY_CLEANUP_BATCH_SIZE) break;
            const candidates = purchaseHistoryCleanupCandidates(owner, cutoff, PURCHASE_HISTORY_CLEANUP_BATCH_SIZE - count);
            if (!candidates.length) continue;
            groups.push({ email, generation: typeof owner.accountGeneration === 'string'
              ? owner.accountGeneration.trim() : '', candidates });
            count += candidates.length;
          }
          return supabaseStore.claimPurchaseHistoryCleanup(slot, cutoff, groups);
        });
        if (!plan || !Number.isSafeInteger(plan.cutoff) || !Array.isArray(plan.groups) ||
            plan.groups.some((group) => !group || typeof group.email !== 'string' ||
              typeof group.generation !== 'string' || !Array.isArray(group.candidates) ||
              !group.candidates.length) ||
            plan.groups.reduce((count, group) => count + group.candidates.length, 0) > PURCHASE_HISTORY_CLEANUP_BATCH_SIZE) {
          throw new Error('Lote da limpeza do histórico inválido.');
        }
        for (const group of plan.groups) {
          const result = await withStoreWrite(async () => {
            const owner = users.users[group.email];
            const generation = owner && typeof owner.accountGeneration === 'string' ? owner.accountGeneration.trim() : '';
            if (!owner || generation !== group.generation) return { hidden: 0, busy: 1 };
            const saved = await supabaseStore.cleanupPurchaseHistory(group.email, group.generation, group.candidates, plan.cutoff);
            if (!saved || typeof saved.busy !== 'boolean') throw new Error('Resposta inválida da limpeza do histórico.');
            if (saved.busy) return { hidden: 0, busy: 1 };
            const candidateIds = new Set(group.candidates.map((purchase) => purchase.id));
            if (!Array.isArray(saved.deletedIds) || !saved.deletedIds.every((id) => typeof id === 'string') ||
                !Array.isArray(saved.hiddenIds) || !saved.hiddenIds.every((id) =>
                  typeof id === 'string' && candidateIds.has(id) && saved.deletedIds.includes(id))) {
              throw new Error('Resposta inválida da limpeza do histórico.');
            }
            owner.deletedPurchaseHistoryIds = saved.deletedIds;
            try {
              await saveUsers(users, usersFilePath);
            } catch (error) {
              console.error('Histórico salvo no Supabase, mas a cópia local falhou:', error);
            }
            return { hidden: saved.hiddenIds.length, busy: 0 };
          });
          hidden += result.hidden;
          busy += result.busy;
        }
      }
      console.info(`Limpeza do histórico de compras: ${hidden} registro(s) ocultado(s), ${busy} conta(s) ocupada(s).`);
      return { hidden, busy };
    })().finally(() => { purchaseHistoryCleanupTask = null; });
    return purchaseHistoryCleanupTask;
  }

  let automaticStatus = 'Fila de R$ 5 em modo manual.';
  let automaticTenStatus = 'Caixa de R$ 10 ainda não separado.';
  let automaticTask = null;
  let automaticRequested = false;

  function notifyAutomaticChange(ownerEmail) {
    for (const client of queueEventClients) {
      if (!readSession(client.request, authenticatedSessions)) client.response.end();
      else client.response.write('data: fila-atualizada\n\n');
    }
    for (const client of accountEventClients) {
      const clientEmail = readSession(client.request, authenticatedSessions);
      if (!clientEmail) client.response.end();
      else if (clientEmail === ownerEmail) client.response.write('data: bloqueio-atualizado\n\n');
    }
  }

  async function localCashBalances(users) {
    if (users.cashHistoryInUsers !== undefined && typeof users.cashHistoryInUsers !== 'boolean') {
      throw new Error('Configuração do histórico do caixa inválida.');
    }
    const automatic = users.cashPurchaseEntries || [];
    if (!Array.isArray(automatic)) throw new Error('Lançamentos automáticos inválidos.');
    const entries = (users.cashHistoryInUsers ? [] : await loadCashEntries(cashFilePath)).concat(automatic);
    const total = entries.reduce((sum, entry) => {
      if (!entry || !Number.isSafeInteger(entry.amount_cents) || entry.amount_cents < 1 ||
          !['entrada', 'saida'].includes(entry.type)) throw new Error('Lançamento do caixa inválido.');
      return sum + BigInt(entry.amount_cents) * (entry.type === 'entrada' ? 1n : -1n);
    }, 0n);
    const ten = getLocalTenCash(users, automatic);
    const tenReserve = ten.tenSeparated
      ? BigInt(ten.tenEntriesCents) - BigInt(ten.tenExitsCents) : 0n;
    const reserved = getManualRetroReserve(users);
    return { total, reserved, tenReserve, available: total - (tenReserve > 0n ? tenReserve : 0n) - reserved };
  }

  function localCashConsumesReserve(cash, amountCents, isTen) {
    const tenAfter = cash.tenReserve - (isTen ? BigInt(amountCents) : 0n);
    return cash.reserved > 0n &&
      cash.total - BigInt(amountCents) < cash.reserved + (tenAfter > 0n ? tenAfter : 0n);
  }

  async function approveManualFive(users, ownerEmail, body, retro) {
    const owner = users.users[ownerEmail];
    const state = owner && owner.state;
    if (!state) throw new HttpError(404, 'Usuário não encontrado.', 'CYCLE_USER_NOT_FOUND');
    const entries = getCycleReentries(state);
    const item = retro
      ? entries.find((entry) => entry.id === body.entryId)
      : (Array.isArray(state.positionPurchases) && state.positionPurchases.find((purchase) => purchase.id === body.purchaseId));
    if (!item || (Number(item.approvedAt) || 0) !== body.approvedAt || item.unitValue !== 5) {
      throw new HttpError(409, 'A posição da fila foi alterada. Atualize o painel.', 'CYCLE_POSITION_CHANGED');
    }
    if (retro && item.stage3Approved) return { balance: state.balance, duplicate: true };
    const positionIndex = retro ? 0 : body.positionIndex;
    const itemId = retro ? body.entryId : body.purchaseId;
    const retroQuantity = retro
      ? item.manualRetro === true ? item.quantity : getLegacyManualRetroQuantity(state, item)
      : null;
    requireExistingCyclePosition(state, retro ? 'reentry' : 'purchase', itemId, positionIndex, body.approvedAt);
    if (retro) {
      if (!supabaseStore) {
        const current = syncQueueMovements(users, buildQueues(users));
        const operational = current.entries.find((entry) => entry.email === ownerEmail &&
          entry.entryType === 'reentry' && entry.purchaseId === itemId && entry.approvedAt === body.approvedAt);
        const stored = operational && current.state.entries.find((entry) => entry.id === operational.id);
        if (operational && operational.stage === 'initial' && stored &&
            stored.retroCreditRevision === operational.revision - 1) {
          throw new HttpError(409, 'Esta posição já foi aprovada na retroalimentação.', 'CYCLE_RETRO_ALREADY_APPROVED');
        }
      }
      if (retroQuantity === null) throw new HttpError(409, 'Recompra histórica pendente de revisão.', 'CYCLE_REVIEW_REQUIRED');
      const queue = buildQueues(users)[5].filter((entry) => entry.entryType === 'reentry' &&
        (entry.manualRetro || entry.legacyRetroEligible));
      const head = queue[0];
      if (!head || queue.some((entry) => entry.approvedAt === head.approvedAt &&
          (entry.email !== head.email || entry.purchaseId !== head.purchaseId))) {
        throw new HttpError(409, 'Ordem da retroalimentação exige revisão.', 'CYCLE_REVIEW_REQUIRED');
      }
      if (head.email !== ownerEmail || head.purchaseId !== itemId || head.approvedAt !== body.approvedAt) {
        throw new HttpError(409, 'Somente a primeira posição da retroalimentação pode ser aprovada.', 'CYCLE_NOT_FIRST');
      }
      if (getDepositLock(state).active) {
        throw new HttpError(409, 'O usuário já possui um bloqueio pendente.', 'CYCLE_BLOCK_ACTIVE');
      }
      if (!hasPaymentForPosition(users.paymentPlans, 5, retroQuantity)) {
        throw new HttpError(409, 'Configure o checkout ou Pix correspondente antes da aprovação.', 'CHECKOUT_NOT_CONFIGURED');
      }
    } else {
      if (item.status !== 'aprovado' ||
          !(item.queueOrigin === 'initial' && !item.cycleUnlockBlockId || item.cycleRestartQueue === true ||
            isLegacyInitialQueuePurchase(state, item)) ||
          item.source === 'referral_bonus') {
        throw new HttpError(409, 'Compra não pertence à fila inicial.', 'CYCLE_POSITION_CHANGED');
      }
      const previous = entries.find((entry) => entry.sourceType === 'purchase' &&
        entry.sourceId === item.id && entry.sourcePositionIndex === positionIndex);
      if (previous) {
        if (previous.manualRetro === true) return { balance: state.balance, duplicate: true };
        throw new HttpError(409, 'Esta posição possui recompra anterior e exige revisão.', 'CYCLE_REVIEW_REQUIRED');
      }
      const operational = await getOperationalQueue(users);
      if (operational.some((entry) => entry.email === ownerEmail && entry.unitValue === 5 &&
          entry.stage === 'retro' && entry.sourceType === 'purchase' && entry.sourceId === itemId &&
          entry.positionIndex === positionIndex && entry.approvedAt === body.approvedAt)) {
        throw new HttpError(409, 'Esta posição já está na retroalimentação.', 'CYCLE_POSITION_IN_RETRO');
      }
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 3 ||
          (item.quantity > 1 && item.consolidatedQueue !== true) || positionIndex !== 0 ||
          item.balanceCredited !== false || (item.cycleApprovals || []).includes(positionIndex)) {
        throw new HttpError(409, 'Esta posição histórica exige revisão.', 'CYCLE_REVIEW_REQUIRED');
      }
    }
    const quantity = retro ? retroQuantity : getPurchaseQueueQuantity(item);
    const before = balanceInCents(state.balance);
    const creditCents = quantity * (retro ? 1000 : 500);
    if (!Number.isSafeInteger(before + creditCents)) {
      throw new HttpError(400, 'Saldo resultante inválido.', 'INVALID_CYCLE_BALANCE');
    }
    if (supabaseStore) {
      let saved;
      const sourcePurchase = retro
        ? (state.positionPurchases || []).find((purchase) => purchase.id === item.sourceId) : item;
      const cycleRestart = sourcePurchase && sourcePurchase.cycleRestartQueue === true;
      const requiresUpdatedManualQueue = cycleRestart || retro && item.manualRetro !== true;
      const legacyInitial = !retro && item.queueOrigin === undefined && item.cycleRestartQueue !== true;
      try {
        const rpc = retro ? 'amigos_aprovar_retro_manual' : 'amigos_aprovar_fila_inicial_manual';
        const params = retro ? { p_email: ownerEmail, p_entry_id: itemId, p_approved_at: body.approvedAt }
          : { p_email: ownerEmail, p_purchase_id: itemId, p_position_index: positionIndex, p_approved_at: body.approvedAt };
        if (legacyInitial) await supabaseStore.confirmInitialQueuePurchase(ownerEmail, itemId);
        saved = requiresUpdatedManualQueue
          ? await supabaseStore.approveManualCycleRestart(rpc, params)
          : await supabaseStore.approveManualRetro(rpc, params);
      } catch (error) {
        if (!error.manualRetroPreflight && !error.manualCycleRestartPreflight) markUncertainSupabaseMutation(error);
        console.error('Falha ao processar a fila manual no Supabase:', error);
        if (error.manualCycleRestartPreflight) {
          throw new HttpError(503, 'Aplique a migração de reinício da fila antes de aprovar este ciclo.', 'CYCLE_RESTART_MIGRATION_REQUIRED');
        }
        if (error.manualRetroPreflight) {
          const message = retro
            ? 'Revise e aplique a migração do checkout manual e seus pré-requisitos.'
            : 'Revise e aplique a migração da retroalimentação manual.';
          throw new HttpError(503, message, 'MANUAL_QUEUE_MIGRATION_REQUIRED');
        }
        let detail = '';
        if (error.status === 400) {
          try { detail = JSON.parse(error.responseBody).message || ''; } catch { detail = ''; }
        }
        throw new HttpError(detail ? 409 : 503, detail || 'Não foi possível processar a fila manual.', 'MANUAL_QUEUE_STORAGE_FAILED');
      }
      uncertainSupabaseMutation = true;
      if (!saved || typeof saved.duplicate !== 'boolean' || !saved.state ||
          (!saved.duplicate && balanceInCents(saved.state.balance) !== before + creditCents)) {
        throw new Error('Resposta inválida da fila manual.');
      }
      const persisted = getCycleReentries(saved.state);
      const actual = retro ? persisted.find((entry) => entry.id === itemId)
        : persisted.find((entry) => entry.sourceType === 'purchase' && entry.sourceId === itemId &&
          entry.sourcePositionIndex === positionIndex);
      const savedPurchase = !retro && Array.isArray(saved.state.positionPurchases)
        ? saved.state.positionPurchases.find((purchase) => purchase.id === itemId) : null;
      const block = saved.state.manualCycleBlock;
      if (!actual || actual.manualRetro !== true || actual.quantity !== quantity ||
          (retro && actual.stage3Approved !== true) ||
          (retro && !saved.duplicate && (!block || block.active !== true ||
            typeof block.id !== 'string' || !block.id.startsWith('stage3:') ||
            block.sourceType !== 'reentry' || block.sourceId !== itemId || block.positionIndex !== 0 ||
            block.approvedAt !== body.approvedAt || block.unitValue !== 5 ||
            block.quantity !== quantity || block.amount !== quantity * 5)) ||
          (!retro && (!savedPurchase || !Array.isArray(savedPurchase.cycleDepartures) ||
            !savedPurchase.cycleDepartures.includes(positionIndex)))) {
        throw new Error('Estado retornado pela fila manual é inválido.');
      }
      owner.state = saved.state;
      uncertainSupabaseMutation = false;
      try { await saveUsers(users, usersFilePath); }
      catch (error) { console.error('A fila foi salva no Supabase, mas a cópia local falhou:', error); }
      return { balance: saved.state.balance, duplicate: saved.duplicate };
    }
    const cash = await localCashBalances(users);
    if (cash.available < BigInt(quantity * (retro ? 500 : 1000))) {
      throw new HttpError(409, 'Caixa insuficiente para o crédito e a reserva.', 'MANUAL_QUEUE_CASH_INSUFFICIENT');
    }
    if (!retro) {
      const initial = buildQueues(users)[5].filter((entry) => entry.initialQueuePurchase === true);
      const head = initial[0];
      if (!head || initial.some((entry) => entry.approvedAt === head.approvedAt &&
          (entry.email !== head.email || entry.purchaseId !== head.purchaseId))) {
        throw new HttpError(409, 'Ordem da fila inicial exige revisão.', 'CYCLE_REVIEW_REQUIRED');
      }
      if (head.email !== ownerEmail || head.purchaseId !== itemId ||
          head.purchasePositionIndex !== positionIndex || head.approvedAt !== body.approvedAt) {
        throw new HttpError(409, 'Somente a primeira posição da fila inicial pode ser aprovada.', 'CYCLE_NOT_FIRST');
      }
    }
    const previousState = structuredClone(state);
    const previousCash = users.cashPurchaseEntries;
    if (previousCash !== undefined && !Array.isArray(previousCash)) throw new Error('Lançamentos automáticos inválidos.');
    if (retro) {
      const source = (state.positionPurchases || []).find((purchase) => purchase.id === item.sourceId);
      if (!source || source.status !== 'aprovado' || source.unitValue !== 5 ||
      getPurchaseQueueQuantity(source) !== quantity) {
        throw new HttpError(409, 'Origem da retroalimentação inválida.', 'CYCLE_REVIEW_REQUIRED');
      }
      state.cycleReentries = entries.map((entry) => entry.id === itemId
        ? { ...entry, quantity, manualRetro: true, stage3Approved: true } : entry);
      state.manualCycleBlock = {
        active: true, id: `stage3:${randomUUID()}`, sourceType: 'reentry', sourceId: itemId,
        positionIndex: 0, approvedAt: body.approvedAt, unitValue: 5, quantity, amount: 5 * quantity
      };
    } else {
      const all = { 5: [], 10: [] };
      buildQueues(users, all);
      const latest = [5, 10].flatMap((amount) => all[amount]).reduce((max, entry) => Math.max(max, entry.approvedAt), 0);
      if (!Number.isSafeInteger(latest + 1)) throw new Error('Ordem da fila inválida.');
      const next = { id: randomUUID(), sourceType: 'purchase', sourceId: itemId, sourcePositionIndex: 0,
        unitValue: 5, quantity, approvedAt: Math.max(Date.now(), latest + 1), cycleApproved: false, manualRetro: true };
      state.cycleReentries = [...entries, next];
      if (item.queueOrigin === undefined) item.queueOrigin = 'initial';
      item.cycleApprovals = [...(item.cycleApprovals || []), positionIndex];
      item.cycleDepartures = [...(item.cycleDepartures || []), positionIndex];
    }
    state.balance = (before + creditCents) / 100;
    users.cashPurchaseEntries = [...(previousCash || []),
      createCycleCashEntry(owner, ownerEmail, retro ? 'Retroalimentação' : 'Etapa 1', creditCents)];
    try { await writeUsers(users); }
    catch (error) {
      owner.state = previousState;
      if (previousCash === undefined) delete users.cashPurchaseEntries;
      else users.cashPurchaseEntries = previousCash;
      console.error('Falha ao salvar a fila manual:', error);
      throw new HttpError(503, 'Não foi possível salvar a fila manual.', 'MANUAL_QUEUE_STORAGE_FAILED');
    }
    return { balance: state.balance, duplicate: false };
  }

  async function processConsolidatedStage3(users, available) {
    const candidates = [];
    for (const [email, owner] of Object.entries(users.users)) {
      const state = owner.state;
      if (!state) continue;
      for (const entry of getCycleReentries(state)) {
        if (entry.sourceType !== 'purchase' || entry.stage3Approved ||
            isCycleDeleted(state, 'reentry', entry.id, 0, entry.approvedAt)) continue;
        const source = (state.positionPurchases || []).find((purchase) =>
          purchase.id === entry.sourceId && purchase.status === 'aprovado' && purchase.consolidatedQueue === true);
        if (source) candidates.push({ email, owner, state, entry, source });
      }
    }
    candidates.sort((a, b) => a.entry.approvedAt - b.entry.approvedAt);
    if (!candidates.length) return null;
    let selected;
    let deferred;
    for (const candidate of candidates) {
      const { email, owner, state, entry, source } = candidate;
      if (source.unitValue !== 5 || entry.unitValue !== 5 || entry.quantity !== source.quantity ||
          !Number.isSafeInteger(source.quantity) || source.quantity < 1 || source.quantity > 3) {
        throw new Error('Recompra consolidada inválida.');
      }
      if (isFiveValueQueueEntryBlocked(users, { email })) continue;
      const existingLock = getDepositLock(state).active;
      if (!existingLock && isAuthorizedAdministrator(owner, email)) {
        deferred = deferred || { status: 'attention', message: 'O usuário da recompra não pode receber outro bloqueio.' };
        continue;
      }
      const amount = source.quantity * 5;
      const required = amount * 2 * 100;
      if (available < BigInt(required)) {
        deferred = deferred || { status: 'insufficient' };
        continue;
      }
      if (!getCheckoutUrl(users.paymentPlans, 5, source.quantity)) {
        deferred = deferred || { status: 'attention', message: `Configure o checkout de R$ ${amount} antes da etapa 3.` };
        continue;
      }
      selected = { ...candidate, amount, required };
      break;
    }
    if (!selected) return deferred;
    const { email, owner, state, entry, source, amount, required } = selected;
    const existingLock = getDepositLock(state).active;
    const blockId = `stage3:${randomUUID()}`;
    if (supabaseStore) {
      let result;
      try {
        result = await supabaseStore.processConsolidatedStage3(email, entry, blockId, users.paymentPlans[amount]);
      } catch (error) {
        markUncertainSupabaseMutation(error);
        throw error;
      }
      if (!result || !['processed', 'disabled', 'insufficient', 'attention'].includes(result.status)) {
        uncertainSupabaseMutation = true;
        throw new Error('Resposta inválida da etapa 3 automática.');
      }
      if (result.status === 'processed') {
        uncertainSupabaseMutation = true;
        const persisted = result.state && getCycleReentries(result.state).find((item) => item.id === entry.id);
        const block = result.state && result.state.manualCycleBlock;
        if (result.email !== email || !persisted || !persisted.stage3Approved ||
            (existingLock
              ? !isDeepStrictEqual(block, state.manualCycleBlock)
              : !block || block.id !== blockId || block.active !== true ||
                block.quantity !== source.quantity || block.amount !== amount) ||
            !isDeepStrictEqual(result.state.needsNextCycle, state.needsNextCycle) ||
            balanceInCents(result.state.balance) !== balanceInCents(state.balance) + required / 2) {
          throw new Error('Estado inválido da etapa 3 automática.');
        }
        getDepositLock(result.state);
        owner.state = result.state;
        uncertainSupabaseMutation = false;
        try {
          await saveUsers(users, usersFilePath);
        } catch (error) {
          console.error('A etapa 3 foi salva no Supabase, mas a cópia local falhou:', error);
        }
      }
      return result;
    }
    const previousState = structuredClone(state);
    const previousCashEntries = users.cashPurchaseEntries;
    if (previousCashEntries !== undefined && !Array.isArray(previousCashEntries)) {
      throw new Error('Lançamentos automáticos inválidos.');
    }
    const balance = balanceInCents(state.balance) + required / 2;
    if (!Number.isSafeInteger(balance)) throw new Error('Saldo do usuário inválido.');
    const retroalimentation = createRetroalimentationEntry(users, entry);
    state.balance = balance / 100;
    state.cycleReentries = [...getCycleReentries(state).map((item) =>
      item.id === entry.id ? { ...item, stage3Approved: true } : item), retroalimentation];
    if (!existingLock) {
      state.manualCycleBlock = {
        active: true, id: blockId, sourceType: 'reentry', sourceId: entry.id,
        positionIndex: 0, approvedAt: entry.approvedAt, unitValue: 5, quantity: source.quantity, amount
      };
    }
    const cashEntry = tagLocalTenCash(users, createCycleCashEntry(owner, email, 'Automático — Etapa 3', required), 5);
    users.cashPurchaseEntries = [...(previousCashEntries || []), cashEntry];
    try {
      await writeUsers(users);
    } catch (error) {
      owner.state = previousState;
      if (previousCashEntries === undefined) delete users.cashPurchaseEntries;
      else users.cashPurchaseEntries = previousCashEntries;
      throw error;
    }
    return { status: 'processed', email };
  }

  async function processAutomaticStep(users, cycle = 5, manualPosition = null) {
    if (!manualPosition) return { status: 'disabled' };
    let enabled;
    let available;
    let ten;
    if (supabaseStore) {
      const cash = await supabaseStore.loadCash();
      enabled = cash.automaticEnabled;
      available = BigInt(cash.totalEntriesCents) - BigInt(cash.totalExitsCents);
      ten = cash;
    } else {
      if (users.cashAutomaticEnabled !== undefined && typeof users.cashAutomaticEnabled !== 'boolean') {
        throw new Error('Configuração do modo automático inválida.');
      }
      enabled = users.cashAutomaticEnabled === true;
      const automaticEntries = users.cashPurchaseEntries || [];
      if (!Array.isArray(automaticEntries)) throw new Error('Lançamentos automáticos inválidos.');
      ten = getLocalTenCash(users, automaticEntries);
      if (users.cashHistoryInUsers !== undefined && typeof users.cashHistoryInUsers !== 'boolean') {
        throw new Error('Configuração do histórico do caixa inválida.');
      }
      const entries = (users.cashHistoryInUsers ? [] : await loadCashEntries(cashFilePath)).concat(automaticEntries);
      available = entries.reduce((sum, entry) => {
        if (!entry || !Number.isSafeInteger(entry.amount_cents) || entry.amount_cents < 1 ||
            !['entrada', 'saida'].includes(entry.type)) throw new Error('Lançamento do caixa inválido.');
        return sum + BigInt(entry.amount_cents) * (entry.type === 'entrada' ? 1n : -1n);
      }, 0n);
    }
    if (cycle === 10 && !ten.tenSeparated) return { status: 'unseparated' };
    if (!supabaseStore) available -= getManualRetroReserve(users);
    if (ten.tenSeparated) {
      const reserve = BigInt(ten.tenEntriesCents) - BigInt(ten.tenExitsCents);
      if (cycle === 10) {
        enabled = ten.tenAutomaticEnabled;
        if (reserve < available) available = reserve;
      } else {
        available -= reserve > 0n ? reserve : 0n;
      }
    }
    if (!enabled && !manualPosition) return { status: 'disabled' };
    let deferredStage3 = null;
    if (cycle === 5 && !manualPosition) {
      deferredStage3 = await processConsolidatedStage3(users, available);
      if (deferredStage3 && deferredStage3.status === 'processed') return deferredStage3;
    }
    const queues = buildQueues(users);
    const amounts = ten.tenSeparated ? [cycle] : [5, 10];
    const candidates = amounts.flatMap((amount) => queues[amount].map((entry) => ({ ...entry, unitValue: amount })))
      .filter((entry) => {
        if (entry.entryType !== 'reentry' || entry.sourceType !== 'purchase') return true;
        const owner = users.users[entry.email];
        const purchases = owner && owner.state && owner.state.positionPurchases;
        return !Array.isArray(purchases) || !purchases.some((purchase) =>
          purchase.id === entry.sourceId && purchase.consolidatedQueue === true);
      })
      .filter((entry) => entry.unitValue !== 5 || !isFiveValueQueueEntryBlocked(users, entry));
    if (!candidates.length) return deferredStage3 || { status: 'empty' };
    candidates.sort((a, b) => a.approvedAt - b.approvedAt);
    const head = candidates[0];
    if (cycle === 10 && candidates.length < 3) return { status: 'waiting' };
    if (manualPosition && (head.email !== manualPosition.email ||
        head.entryType !== manualPosition.entryType || head.purchaseId !== manualPosition.id ||
        head.purchasePositionIndex !== manualPosition.index || head.approvedAt !== manualPosition.approvedAt)) {
      return { status: 'attention', message: 'A posição deve ser a primeira da fila de R$ 10.' };
    }
    if (candidates.some((entry) => entry.approvedAt === head.approvedAt &&
        (entry.email !== head.email || entry.entryType !== head.entryType || entry.purchaseId !== head.purchaseId))) {
      return { status: 'attention', message: 'Há posições com a mesma data de entrada; verifique a ordem da fila.' };
    }
    const owner = users.users[head.email];
    if (!owner || !owner.state) throw new Error('Usuário da primeira posição não encontrado.');
    const state = owner.state;
    const existingLock = getDepositLock(state).active;
    if (manualPosition && existingLock) {
      return { status: 'attention', message: 'O usuário da primeira posição possui outro bloqueio.' };
    }
    const reentries = getCycleReentries(state);
    let source;
    let required;
    if (head.entryType === 'purchase') {
      if (head.cycleApproved) {
        return { status: 'attention', message: 'A primeira posição já foi aprovada e continua na fila.' };
      }
      source = (state.positionPurchases || []).find((item) => item.id === head.purchaseId);
      if (!source || source.status !== 'aprovado') throw new Error('Compra da primeira posição inválida.');
      if (source.consolidatedQueue === true && !head.repurchaseReady) {
        return { status: 'waiting' };
      }
      if (source.consolidatedQueue === true && supabaseStore) {
        await supabaseStore.checkConsolidatedQueueMigration();
      }
      required = head.unitValue * (cycle === 10 ? 1 : head.purchasedPositions) * 100;
    } else {
      const entry = reentries.find((item) => item.id === head.purchaseId);
      if (!entry) throw new Error('Recompra da primeira posição não encontrada.');
      source = entry.sourceType === 'purchase'
        ? (state.positionPurchases || []).find((item) => item.id === entry.sourceId && item.status === 'aprovado')
        : reentries.find((item) => item.id === entry.sourceId);
      if (!source || source.unitValue !== entry.unitValue) throw new Error('Origem da recompra inválida.');
      required = entry.unitValue * (cycle === 10 ? 1 : (source.quantity === undefined ? 1 : source.quantity)) * 2 * 100;
    }
    if (!Number.isSafeInteger(required) || required < 1) throw new Error('Valor automático inválido.');
    if (available < BigInt(required)) return { status: 'insufficient' };
    const amount = head.unitValue * head.purchasedPositions;
    const plan = users.paymentPlans[amount];
    if (head.entryType === 'reentry' && !manualPosition) {
      if (!existingLock && isAuthorizedAdministrator(owner, head.email)) {
        return { status: 'attention', message: 'O usuário da primeira posição não pode receber outro bloqueio.' };
      }
      if (!Number.isSafeInteger(amount) || amount > 9999999 ||
          !hasPaymentForPosition(users.paymentPlans, head.unitValue, head.purchasedPositions)) {
        return { status: 'attention', message: `Configure o Pix de R$ ${amount} antes da etapa 3.` };
      }
    }
    if (supabaseStore) {
      let result;
      try {
        result = await supabaseStore.processCashStep(head, plan, ten.tenSeparated ? cycle : null, Boolean(manualPosition));
      } catch (error) {
        markUncertainSupabaseMutation(error);
        throw error;
      }
      if (!result || !['processed', 'disabled', 'empty', 'insufficient', 'attention', 'waiting'].includes(result.status)) {
        uncertainSupabaseMutation = true;
        throw new Error('Resposta inválida do processamento automático.');
      }
      if (result.status === 'processed') {
        if (result.email !== head.email || !result.state || typeof result.state !== 'object' ||
            (existingLock && (!isDeepStrictEqual(result.state.manualCycleBlock, state.manualCycleBlock) ||
              !isDeepStrictEqual(result.state.needsNextCycle, state.needsNextCycle)))) {
          uncertainSupabaseMutation = true;
          throw new Error('Estado automático retornado pelo Supabase é inválido.');
        }
        owner.state = result.state;
        try {
          await saveUsers(users, usersFilePath);
        } catch (error) {
          console.error('A operação automática foi salva no Supabase, mas a cópia local falhou:', error);
        }
      }
      return result;
    }

    const previousState = structuredClone(state);
    const previousCashEntries = users.cashPurchaseEntries;
    if (previousCashEntries !== undefined && !Array.isArray(previousCashEntries)) {
      throw new Error('Lançamentos automáticos inválidos.');
    }
    const newBalance = balanceInCents(state.balance) + (head.entryType === 'reentry' ? required / 2 : required);
    if (!Number.isSafeInteger(newBalance)) throw new Error('Saldo do usuário inválido.');
    const cashEntry = tagLocalTenCash(users, createCycleCashEntry(owner, head.email,
      head.entryType === 'purchase' ? 'Automático — Etapa 1' : 'Automático — Etapa 3', required), head.unitValue);
    let newReentry;
    if (head.entryType === 'purchase' && !head.repurchaseApproved) {
      const allCycles = { 5: [], 10: [] };
      buildQueues(users, allCycles);
      const latest = [5, 10].reduce((max, amountKey) =>
        allCycles[amountKey].reduce((value, item) => Math.max(value, item.approvedAt), max), 0);
      if (!Number.isSafeInteger(latest + 1)) throw new Error('Ordem da fila inválida.');
      newReentry = {
        id: randomUUID(), sourceType: 'purchase', sourceId: head.purchaseId,
        sourcePositionIndex: head.purchasePositionIndex, unitValue: head.unitValue,
        quantity: head.purchasedPositions, approvedAt: Math.max(Date.now(), latest + 1), cycleApproved: false
      };
    }
    if (head.entryType === 'purchase') {
      const approvals = source.cycleApprovals || [];
      const departures = source.cycleDepartures || [];
      source.cycleApprovals = [...approvals, head.purchasePositionIndex];
      source.cycleDepartures = [...departures, head.purchasePositionIndex];
      if (newReentry) state.cycleReentries = [...reentries, newReentry];
    } else {
      state.cycleReentries = [...reentries.map((item) => item.id === head.purchaseId ? { ...item, stage3Approved: true } : item),
        createRetroalimentationEntry(users, reentries.find((item) => item.id === head.purchaseId))];
      if (!manualPosition && !existingLock) {
        state.manualCycleBlock = {
          active: true, id: randomUUID(), sourceType: 'reentry', sourceId: head.purchaseId,
          positionIndex: 0, approvedAt: head.approvedAt, unitValue: head.unitValue,
          quantity: head.purchasedPositions, amount
        };
      }
    }
    state.balance = newBalance / 100;
    users.cashPurchaseEntries = [...(previousCashEntries || []), cashEntry];
    try {
      await writeUsers(users);
    } catch (error) {
      owner.state = previousState;
      if (previousCashEntries === undefined) delete users.cashPurchaseEntries;
      else users.cashPurchaseEntries = previousCashEntries;
      throw error;
    }
    return { status: 'processed', email: head.email };
  }

  async function processManualTenStep(users, position) {
    const result = await processAutomaticStep(users, 10, position);
    if (result.status !== 'processed') {
      const message = result.message || (result.status === 'waiting'
        ? 'Aguarde duas posições posteriores na fila de R$ 10.'
        : result.status === 'insufficient'
          ? 'Saldo insuficiente na reserva do ciclo de R$ 10.'
          : result.status === 'unseparated'
            ? 'Ative a separação do caixa de R$ 10 primeiro.'
            : 'A posição não está disponível para aprovação.');
      throw new HttpError(409, message, 'CYCLE_TEN_STEP_UNAVAILABLE');
    }
    return users.users[position.email].state;
  }

  function requestAutomaticProcessing(users) {
    automaticRequested = true;
    if (automaticTask) return automaticTask;
    automaticTask = (async () => {
      do {
        automaticRequested = false;
        let result;
        do {
          result = await withStoreWrite(() => processAutomaticStep(users));
          if (result.status === 'processed') notifyAutomaticChange(result.email);
        } while (result.status === 'processed');
        automaticStatus = result.status === 'attention' ? result.message
          : result.status === 'insufficient' ? 'Saldo insuficiente para a primeira posição.'
            : result.status === 'waiting' ? 'Aguardando dois novos usuários na fila de R$ 5.'
            : result.status === 'empty' ? 'Não há posições pendentes.' : 'Fila de R$ 5 em modo manual.';
        do {
          result = await withStoreWrite(() => processAutomaticStep(users, 10));
          if (result.status === 'processed') notifyAutomaticChange(result.email);
        } while (result.status === 'processed');
        automaticTenStatus = result.status === 'attention' ? result.message
          : result.status === 'insufficient' ? 'Saldo insuficiente para a primeira posição de R$ 10.'
            : result.status === 'waiting' ? 'Aguardando duas posições posteriores na fila de R$ 10.'
            : result.status === 'empty' ? 'Não há posições de R$ 10 pendentes.'
              : result.status === 'unseparated' ? 'Caixa de R$ 10 ainda não separado.' : 'Fila de R$ 10 em modo manual.';
      } while (automaticRequested);
    })().catch((error) => {
      automaticStatus = uncertainSupabaseMutation
        ? 'Resultado financeiro incerto. Reinicie o servidor para sincronizar o Supabase.'
        : 'Processamento interrompido. Verifique o armazenamento e a fila.';
      automaticTenStatus = automaticStatus;
      console.error('Falha no processamento automático do caixa:', error);
    }).finally(() => {
      automaticTask = null;
      if (automaticRequested) requestAutomaticProcessing(users);
    });
    return automaticTask;
  }

  usersPromise.then((result) => {
    if (result.users) requestAutomaticProcessing(result.users);
  });

  function getUserStoreWriteError(error, operation) {
    if (error.isStaleReferral) {
      return new HttpError(400, 'O link de indicação é inválido ou não está mais disponível.', 'INVALID_REFERRAL');
    }
    if (error.isCpfConflict) {
      return new HttpError(409, 'CPF já cadastrado.', 'CPF_IN_USE');
    }
    if (error.isEmailConflict) {
      return new HttpError(409, 'E-mail já cadastrado.', 'EMAIL_IN_USE');
    }
    console.error(`Falha ao ${operation} no armazenamento de contas:`, error);
    return new HttpError(
      503,
      'Não foi possível salvar os dados da conta no armazenamento configurado. Verifique a conexão e o schema do banco e tente novamente.',
      'USER_STORE_WRITE_FAILED'
    );
  }

  async function provisionAdministrator(users, email, password, profile = {}) {
    if (email !== ADMIN_EMAIL || !matchesAdminBootstrapPassword(password, adminBootstrapPassword)) {
      throw new HttpError(403, 'A senha inicial de ADM não é válida.', 'INVALID_ADMIN_BOOTSTRAP_PASSWORD');
    }
    if (adminRegistrationInProgress) {
      throw new HttpError(409, 'A configuração do ADM já está em andamento.', 'ADMIN_REGISTRATION_IN_PROGRESS');
    }

    adminRegistrationInProgress = true;
    try {
      const salt = randomBytes(16);
      const derivedKey = await scryptAsync(password, salt, 64);
      const existingEntry = Object.entries(users.users).find(([storedEmail, user]) =>
        normalizeEmailAddress(storedEmail) === email ||
        normalizeEmailAddress(user.email) === email
      );
      const existingKey = existingEntry && existingEntry[0];
      const previousUser = existingEntry && existingEntry[1];
      const user = previousUser ? { ...previousUser } : {
        name: profile.name || 'Administrador',
        email,
        accountGeneration: randomUUID(),
        referralCode: createReferralCode(users),
        referrals: [],
        state: createInitialState()
      };
      if (!previousUser && profile.phone) user.phone = profile.phone;
      if (!previousUser && profile.cpf) user.cpf = profile.cpf;
      if (!previousUser && profile.pixKey) user.pixKey = profile.pixKey;
      if (!previousUser && profile.referredBy) user.referredBy = profile.referredBy;
      user.email = email;
      user.role = 'admin';
      user.adminAccessProvisioned = true;
      user.passwordHash = `${salt.toString('hex')}:${derivedKey.toString('hex')}`;
      if (!user.name) user.name = 'Administrador';
      if (!user.referralCode) user.referralCode = createReferralCode(users);
      if (!Array.isArray(user.referrals)) user.referrals = [];
      if (!user.state || typeof user.state !== 'object') user.state = createInitialState();
      delete user.adminEmailVerified;
      delete user.passwordReset;

      users.users[email] = user;
      if (existingKey && existingKey !== email) delete users.users[existingKey];
      try {
        await persistUsers(users);
      } catch (error) {
        delete users.users[email];
        if (existingKey) users.users[existingKey] = previousUser;
        throw getUserStoreWriteError(error, 'salvar a conta ADM');
      }

      adminBootstrapPassword = '';
      recoveryRequests.delete(email);
      for (const [sessionId, sessionEmail] of authenticatedSessions) {
        if (normalizeEmailAddress(sessionEmail) === email) authenticatedSessions.delete(sessionId);
      }
      return user;
    } finally {
      adminRegistrationInProgress = false;
    }
  }

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);

      if (request.method === 'GET' && url.pathname === '/') {
        const sessionEmail = readSession(request, authenticatedSessions);
        const loadedStore = usersPromise ? (await usersPromise).users : null;
        const user = sessionEmail && loadedStore ? loadedStore.users?.[sessionEmail] : null;
        const administrator = loadedStore ? loadedStore.users?.[ADMIN_EMAIL] : null;
        const update = normalizeDesignerUpdate((administrator || {}).designerUpdate);
        const scheduleDue = update.scheduleMode === 'scheduled' && update.scheduledAt && update.scheduledAt <= Date.now();
        const useNewDesigner = Boolean(user && isAuthorizedAdministrator(user, sessionEmail) || update.activeForAll || scheduleDue ||
          (user && update.targetedEmails.includes(normalizeEmailAddress(sessionEmail))));
        const html = await fs.readFile(path.join(__dirname, useNewDesigner ? 'index.html' : 'public/index.html'));
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        response.end(html);
        return;
      }

      // Servir todos os arquivos de /public/assets, incluindo as artes da atualização 2027.
      if (request.method === 'GET' && url.pathname.startsWith('/assets/')) {
        const assetName = decodeURIComponent(url.pathname.slice('/assets/'.length));
        if (!assetName || assetName.includes('/') || assetName.includes('\\\\') || assetName.includes('..')) {
          sendJson(response, 400, { error: 'Caminho de imagem inválido.' });
          return;
        }
        const assetPath = path.join(__dirname, 'public', 'assets', assetName);
        const contentTypes = {
          '.png': 'image/png',
          '.webp': 'image/webp',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.svg': 'image/svg+xml',
          '.gif': 'image/gif',
          '.ico': 'image/x-icon'
        };
        try {
          const asset = await fs.readFile(assetPath);
          const contentType = contentTypes[path.extname(assetName).toLowerCase()] || 'application/octet-stream';
          response.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800'
          });
          response.end(asset);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          sendJson(response, 404, { error: 'Arquivo de imagem não encontrado.' });
        }
        return;
      }

      if (request.method === 'GET' && url.pathname === '/assets/amigos-de-fe.png') {
        try {
          const logo = await fs.readFile(path.join(__dirname, 'public', 'assets', 'amigos-de-fe.png'));
          response.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=3600'
          });
          response.end(logo);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          sendJson(response, 404, { error: 'Imagem do logótipo não encontrada.' });
        }
        return;
      }

      const usersResult = await usersPromise;
      if (usersResult.error) {
        sendJson(response, 503, {
          error: 'Não foi possível carregar as contas do armazenamento configurado. Verifique a conexão e o schema do banco e tente novamente.',
          code: 'USER_STORE_UNAVAILABLE'
        });
        return;
      }
      const users = usersResult.users;

      const registerPageMatch = request.method === 'GET' && url.pathname.match(/^\/register\/([^/]+)\/?$/);
      if (registerPageMatch) {
        let ref = '';
        try { ref = decodeURIComponent(registerPageMatch[1]); } catch { ref = ''; }
        const referrer = findReferralEntry(users, ref);
        let html = await fs.readFile(path.join(__dirname, 'public', 'index.html'), 'utf8');
        if (referrer) {
          const escapeAttr = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
          const referrerName = String(referrer[1].name || '').trim().split(/\s+/)[0];
          const meta = `<meta property="og:title" content="${escapeAttr(`${referrerName} convidou você para o Amigos de Fé`)}">\n`
            + `<meta property="og:description" content="${escapeAttr(`Crie sua conta pelo convite de ${referrerName}.`)}">\n`
            + '<meta property="og:type" content="website">\n';
          html = html.replace('</head>', () => `${meta}</head>`);
        }
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        response.end(html);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/forgot-password') {
        const body = await readBody(request);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new HttpError(400, 'Informe um e-mail válido.', 'INVALID_EMAIL');
        }

        const now = Date.now();
        const lastRequestedAt = recoveryRequests.get(email);
        if (lastRequestedAt && now - lastRequestedAt < RESET_REQUEST_COOLDOWN_MS) {
          throw new HttpError(429, 'Aguarde um minuto antes de solicitar outro código.', 'RESET_RATE_LIMIT');
        }
        recoveryRequests.set(email, now);

        const user = users.users[email];
        if (user && isAuthorizedAdministrator(user, email) && !sendRecoveryEmail) {
          recoveryRequests.delete(email);
          throw new HttpError(503, 'A recuperação da senha ADM pelo fluxo Esqueci a senha exige envio de e-mail. Configure SMTP no servidor.', 'ADMIN_RECOVERY_EMAIL_NOT_CONFIGURED');
        }
        if (!user) {
          sendJson(response, 200, sendRecoveryEmail ? { sent: true } : { sent: true, mode: 'demo' });
          return;
        }

        const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
        const salt = randomBytes(16);
        const codeHash = await scryptAsync(code, salt, 64);
        user.passwordReset = {
          salt: salt.toString('hex'),
          codeHash: codeHash.toString('hex'),
          expiresAt: now + RESET_CODE_TTL_MS,
          attempts: 0
        };
        await persistUsers(users);

        if (sendRecoveryEmail) {
          try {
            await sendRecoveryEmail(email, code);
          } catch (error) {
            console.error('Falha ao enviar e-mail de recuperação:', error);
            delete user.passwordReset;
            recoveryRequests.delete(email);
            await persistUsers(users);
            throw new HttpError(503, 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.', 'EMAIL_SEND_FAILED');
          }
          sendJson(response, 200, { sent: true });
          return;
        }

        sendJson(response, 200, { sent: true, mode: 'demo', demoCode: code });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/reset-password') {
        const body = await readBody(request);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';

        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new HttpError(400, 'Informe um e-mail válido.', 'INVALID_EMAIL');
        }
        if (!/^\d{8}$/.test(code)) {
          throw new HttpError(400, 'Informe o código de 8 dígitos.', 'INVALID_RESET_CODE');
        }
        if (password.length < 8 || password.length > 128) {
          throw new HttpError(400, 'A nova senha deve ter entre 8 e 128 caracteres.', 'INVALID_PASSWORD');
        }

        const user = users.users[email];
        const challenge = user && user.passwordReset;
        if (
          !challenge ||
          !Number.isFinite(challenge.expiresAt) ||
          challenge.expiresAt <= Date.now() ||
          !Number.isInteger(challenge.attempts) ||
          challenge.attempts >= RESET_CODE_MAX_ATTEMPTS
        ) {
          if (user && challenge) {
            delete user.passwordReset;
            await persistUsers(users);
          }
          throw new HttpError(400, 'Código inválido ou expirado. Solicite um novo código.', 'INVALID_RESET_CODE');
        }

        const expected = Buffer.from(challenge.codeHash, 'hex');
        const salt = Buffer.from(challenge.salt, 'hex');
        if (expected.length !== 64 || salt.length !== 16) {
          delete user.passwordReset;
          await persistUsers(users);
          throw new HttpError(400, 'Código inválido ou expirado. Solicite um novo código.', 'INVALID_RESET_CODE');
        }
        const actual = await scryptAsync(code, salt, expected.length);
        if (!timingSafeEqual(expected, actual)) {
          challenge.attempts += 1;
          if (challenge.attempts >= RESET_CODE_MAX_ATTEMPTS) delete user.passwordReset;
          await persistUsers(users);
          throw new HttpError(400, 'Código inválido ou expirado. Solicite um novo código.', 'INVALID_RESET_CODE');
        }

        const saltForPassword = randomBytes(16);
        const passwordHash = await scryptAsync(password, saltForPassword, 64);
        user.passwordHash = `${saltForPassword.toString('hex')}:${passwordHash.toString('hex')}`;
        delete user.passwordReset;
        await persistUsers(users);
        recoveryRequests.delete(email);
        for (const [sessionId, sessionEmail] of authenticatedSessions) {
          if (sessionEmail === email) authenticatedSessions.delete(sessionId);
        }
        sendJson(response, 200, { passwordUpdated: true });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/forgot-password') {
        const body = await readBody(request);
        const identifier = typeof body.identifier === 'string' ? body.identifier.trim().toLowerCase() : '';
        if (!identifier || identifier.length > 254) {
          throw new HttpError(400, 'Informe seu e-mail ou WhatsApp.', 'INVALID_IDENTIFIER');
        }
        const now = Date.now();
        const ip = request.socket.remoteAddress || 'unknown';
        const ipHits = (manualResetIpHits.get(ip) || []).filter((time) => now - time < MANUAL_RESET_IP_WINDOW_MS);
        if (ipHits.length >= MANUAL_RESET_IP_LIMIT) {
          throw new HttpError(429, 'Muitas solicitações. Tente novamente mais tarde.', 'RESET_RATE_LIMIT');
        }
        ipHits.push(now);
        manualResetIpHits.set(ip, ipHits);

        const neutral = { requested: true, message: 'Se a conta existir, o ADM enviará um código pelo WhatsApp.' };
        const digits = identifier.replace(/\D/g, '');
        const entry = Object.entries(users.users).find(([userEmail, user]) => {
          if (isAuthorizedAdministrator(user, userEmail)) return false;
          if (userEmail === identifier) return true;
          const phone = typeof user.phone === 'string' ? user.phone.replace(/\D/g, '') : '';
          return digits.length >= 10 && phone && (phone === digits || phone === `55${digits}` || phone.endsWith(digits));
        });
        const lastAt = entry ? manualResetCooldown.get(entry[0]) : 0;
        if (!entry || (lastAt && now - lastAt < RESET_REQUEST_COOLDOWN_MS)) {
          sendJson(response, 200, neutral);
          return;
        }
        manualResetCooldown.set(entry[0], now);
        await withStoreWrite(async () => {
          const resets = await loadManualResets();
          for (const item of resets) if (item.email === entry[0] && item.status !== 'usado') item.status = 'usado';
          resets.push(createManualReset(entry[0], entry[1], now));
          await saveManualResets(resets);
        });
        sendJson(response, 200, neutral);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/reset-password') {
        const body = await readBody(request);
        const identifier = typeof body.identifier === 'string' ? body.identifier.trim().toLowerCase() : '';
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!identifier || identifier.length > 254) {
          throw new HttpError(400, 'Informe seu e-mail ou WhatsApp.', 'INVALID_IDENTIFIER');
        }
        if (!/^\d{6}$/.test(code)) {
          throw new HttpError(400, 'Informe o código de 6 dígitos.', 'INVALID_RESET_CODE');
        }
        if (password.length < 8 || password.length > 128) {
          throw new HttpError(400, 'A nova senha deve ter entre 8 e 128 caracteres.', 'INVALID_PASSWORD');
        }
        const invalid = () => new HttpError(400, 'Código inválido ou expirado. Solicite um novo código.', 'INVALID_RESET_CODE');
        const digits = identifier.replace(/\D/g, '');
        const saltForPassword = randomBytes(16);
        const passwordHash = await scryptAsync(password, saltForPassword, 64);
        await withStoreWrite(async () => {
          const resets = await loadManualResets();
          const now = Date.now();
          const candidates = resets.filter((item) => {
            if (item.status === 'usado' || item.expiresAt <= now) return false;
            const user = users.users[item.email];
            const phone = user && typeof user.phone === 'string' ? user.phone.replace(/\D/g, '') : '';
            return item.email === identifier || (digits.length >= 10 && phone && (phone === digits || phone === `55${digits}` || phone.endsWith(digits)));
          });
          const item = candidates[candidates.length - 1];
          if (!item || !users.users[item.email]) throw invalid();
          const a = Buffer.from(item.code);
          const b = Buffer.from(code);
          if (a.length !== b.length || !timingSafeEqual(a, b)) {
            item.attempts = (item.attempts || 0) + 1;
            if (item.attempts >= RESET_CODE_MAX_ATTEMPTS) item.status = 'usado';
            await saveManualResets(resets);
            throw invalid();
          }
          const user = users.users[item.email];
          user.passwordHash = `${saltForPassword.toString('hex')}:${passwordHash.toString('hex')}`;
          delete user.passwordReset;
          await writeUsers(users);
          item.status = 'usado';
          item.usedAt = now;
          await saveManualResets(resets);
          for (const [sessionId, sessionEmail] of authenticatedSessions) {
            if (sessionEmail === item.email) authenticatedSessions.delete(sessionId);
          }
        });
        sendJson(response, 200, { passwordUpdated: true });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/register') {
        const body = await readBody(request);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const cpf = normalizeCpf(body.cpf);
        const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
        const pixKeyType = typeof body.pixKeyType === 'string' ? body.pixKeyType : '';
        const pixKey = typeof body.pixKey === 'string' ? body.pixKey.trim() : '';
        const referralCode = typeof body.referralCode === 'string' ? body.referralCode.trim() : '';

        if (name.length < 2 || name.length > 80) {
          throw new HttpError(400, 'Informe um nome entre 2 e 80 caracteres.', 'INVALID_NAME');
        }
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new HttpError(400, 'Informe um e-mail válido.', 'INVALID_EMAIL');
        }
        const maintenance = normalizeMaintenanceConfig(users.users[ADMIN_EMAIL]?.maintenanceConfig);
        if (maintenance.active && !maintenance.allowedEmails.includes(email)) {
          throw new HttpError(503, 'O sistema está em manutenção. Tente novamente mais tarde.', 'MAINTENANCE_MODE');
        }
        if (!isValidCpf(cpf)) {
          throw new HttpError(400, 'Informe um CPF válido, com ou sem pontuação.', 'INVALID_CPF');
        }
        if (password.length < 8 || password.length > 128) {
          throw new HttpError(400, 'A senha deve ter entre 8 e 128 caracteres.', 'INVALID_PASSWORD');
        }
        if (phone && !isValidBrazilianPhone(phone)) {
          throw new HttpError(400, 'Informe um telefone brasileiro válido com DDD.', 'INVALID_PHONE');
        }
        if (!pixKey) {
          throw new HttpError(400, 'Chave Pix não adicionada', 'PIX_KEY_REQUIRED');
        }
        if (!isValidPixKey(pixKeyType, pixKey)) {
          throw new HttpError(400, 'Confira o tipo e o formato da chave Pix informada.', 'INVALID_PIX_KEY');
        }
        const latestUsers = supabaseStore
          ? await withStoreWrite(() => loadCurrentUsers(users))
          : users;
        const referralEntry = findReferralEntry(latestUsers, referralCode);
        if (body.referralCode !== undefined && (typeof body.referralCode !== 'string' || !referralEntry)) {
          throw new HttpError(400, 'O link de indicação é inválido ou não está mais disponível.', 'INVALID_REFERRAL');
        }
        if (latestUsers.users[email]) {
          throw new HttpError(409, 'E-mail já cadastrado.', 'EMAIL_IN_USE');
        }
        if (
          registeringCpfs.has(cpf) ||
          Object.values(latestUsers.users).some((user) => getUserCpf(user) === cpf)
        ) {
          throw new HttpError(409, 'CPF já cadastrado.', 'CPF_IN_USE');
        }

        registeringCpfs.add(cpf);
        try {
          if (
            email === ADMIN_EMAIL &&
            !hasAuthorizedAdministrator(latestUsers) &&
            matchesAdminBootstrapPassword(password, adminBootstrapPassword)
          ) {
            const user = await provisionAdministrator(users, email, password, {
              name,
              cpf,
              phone: phone ? `+55${normalizeBrazilianPhone(phone)}` : '',
              pixKey: pixKey ? {
                type: pixKeyType,
                value: normalizePixKey(pixKeyType, pixKey)
              } : null,
              referredBy: referralEntry && referralEntry[0]
            });
            setSession(response, request, authenticatedSessions, email);
            sendJson(response, 201, {
              authenticated: true,
              user: { name: user.name, email, role: 'admin' }
            });
            return;
          }

          const salt = randomBytes(16);
          const derivedKey = await scryptAsync(password, salt, 64);
          const user = await withStoreWrite(async () => {
            const current = await loadCurrentUsers(users);
            if (current.users[email]) {
              throw new HttpError(409, 'E-mail já cadastrado.', 'EMAIL_IN_USE');
            }
            if (Object.values(current.users).some((existing) => getUserCpf(existing) === cpf)) {
              throw new HttpError(409, 'CPF já cadastrado.', 'CPF_IN_USE');
            }
            const currentReferrer = referralEntry && current.users[referralEntry[0]];
            if (referralEntry && (!currentReferrer || currentReferrer.referralCode !== referralEntry[1].referralCode ||
                (referralEntry[1].accountGeneration &&
                  currentReferrer.accountGeneration !== referralEntry[1].accountGeneration))) {
              throw new HttpError(400, 'O link de indicação é inválido ou não está mais disponível.', 'INVALID_REFERRAL');
            }
            const created = {
              name,
              email,
              cpf,
              role: 'user',
              accountGeneration: randomUUID(),
              referralCode: createReferralCode(current),
              referrals: [],
              passwordHash: `${salt.toString('hex')}:${derivedKey.toString('hex')}`,
              state: createInitialState()
            };
            if (referralEntry) {
              created.referredBy = referralEntry[0];
              if (currentReferrer.accountGeneration) {
                created.referredByGeneration = currentReferrer.accountGeneration;
              }
            }
            if (phone) created.phone = `+55${normalizeBrazilianPhone(phone)}`;
            if (pixKey) {
              created.pixKey = { type: pixKeyType, value: normalizePixKey(pixKeyType, pixKey) };
            }
            if (supabaseStore) {
              try {
                await supabaseStore.createUser(email, created);
              } catch (error) {
                throw getUserStoreWriteError(error, 'salvar a nova conta');
              }
              synchronizeCachedUsers(users, current);
              users.users[email] = created;
              if (currentReferrer && !users.users[referralEntry[0]]) {
                users.users[referralEntry[0]] = currentReferrer;
              }
              try {
                await saveUsers(users, usersFilePath);
              } catch (error) {
                console.error('Conta criada no Supabase, mas a cópia local não pôde ser atualizada:', error);
                throw new HttpError(503, 'A conta foi criada, mas a cópia local não pôde ser atualizada. Entre usando seus dados.', 'USER_CREATE_LOCAL_SYNC_FAILED');
              }
            } else {
              users.users[email] = created;
              try {
                await writeUsers(users);
              } catch (error) {
                delete users.users[email];
                throw getUserStoreWriteError(error, 'salvar a nova conta');
              }
            }
            setSession(response, request, authenticatedSessions, email);
            return created;
          });
          sendJson(response, 201, {
            authenticated: true,
            user: {
              name,
              email,
              role: isAuthorizedAdministrator(user, email) ? 'admin' : 'user'
            }
          });
        } finally {
          registeringCpfs.delete(cpf);
        }
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/login') {
        const body = await readBody(request);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';

        if (
          email === ADMIN_EMAIL &&
          !hasAuthorizedAdministrator(users) &&
          matchesAdminBootstrapPassword(password, adminBootstrapPassword)
        ) {
          const user = await provisionAdministrator(users, email, password);
          setSession(response, request, authenticatedSessions, email, body.rememberMe === true || body.rememberMe === 'true');
          sendJson(response, 200, {
            authenticated: true,
            user: { name: user.name, email, role: 'admin' }
          });
          return;
        }

        const user = users.users[email];
        if (!user || typeof user.passwordHash !== 'string') {
          throw new HttpError(401, 'E-mail ou senha incorretos.', 'INVALID_CREDENTIALS');
        }
        const [saltHex, hashHex] = user.passwordHash.split(':');
        const salt = Buffer.from(saltHex || '', 'hex');
        const expected = Buffer.from(hashHex || '', 'hex');
        if (salt.length !== 16 || expected.length !== 64) {
          console.error(`Dados de autenticação inválidos para a conta ${email}.`);
          throw new HttpError(
            503,
            'Não foi possível validar esta conta porque os dados de autenticação estão inconsistentes. Contate o suporte.',
            'INVALID_STORED_CREDENTIALS'
          );
        }
        const actual = await scryptAsync(password, salt, expected.length);
        if (!timingSafeEqual(expected, actual)) {
          throw new HttpError(401, 'E-mail ou senha incorretos.', 'INVALID_CREDENTIALS');
        }
        const maintenance = normalizeMaintenanceConfig(users.users[ADMIN_EMAIL]?.maintenanceConfig);
        if (maintenance.active && !isAuthorizedAdministrator(user, email) && !maintenance.allowedEmails.includes(email)) {
          throw new HttpError(503, 'O sistema está em manutenção. Tente novamente mais tarde.', 'MAINTENANCE_MODE');
        }
        setSession(response, request, authenticatedSessions, email, body.rememberMe === true || body.rememberMe === 'true');
        sendJson(response, 200, {
          authenticated: true,
          user: {
            name: user.name,
            email,
            role: isAuthorizedAdministrator(user, email) ? 'admin' : 'user'
          }
        });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/logout') {
        clearSession(request, response, authenticatedSessions);
        sendJson(response, 200, { authenticated: false });
        return;
      }

      const email = readSession(request, authenticatedSessions);
      if (request.method === 'POST' && url.pathname === '/api/admin/purchases/history/cleanup') {
        const authorization = typeof request.headers.authorization === 'string'
          ? request.headers.authorization : '';
        const provided = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        const expectedBuffer = Buffer.from(cleanupKey);
        const providedBuffer = Buffer.from(provided);
        const hasKey = cleanupKey && providedBuffer.length === expectedBuffer.length &&
          timingSafeEqual(providedBuffer, expectedBuffer);
        if (!hasKey && (!email || !users.users[email] || !isAuthorizedAdministrator(users.users[email], email))) {
          throw new HttpError(403, 'Acesso restrito à limpeza administrativa.', 'ADMIN_ACCESS_REQUIRED');
        }
        try {
          const result = await runPurchaseHistoryCleanup();
          if (result.busy) {
            sendJson(response, 503, { ...result, error: 'Há contas em uso; tente novamente.',
              code: 'PURCHASE_HISTORY_CLEANUP_BUSY' });
          } else {
            sendJson(response, 200, result);
          }
        } catch (error) {
          console.error('Falha na limpeza do histórico de compras:', error);
          throw new HttpError(503, 'Não foi possível concluir a limpeza do histórico.', 'PURCHASE_HISTORY_CLEANUP_FAILED');
        }
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/session') {
        const user = email && users.users[email];
        sendJson(response, 200, user
          ? {
            authenticated: true,
            user: {
              name: user.name,
              email: user.email,
              role: isAuthorizedAdministrator(user, email) ? 'admin' : 'user'
            }
          }
          : { authenticated: false });
        return;
      }

      const currentUser = email && users.users[email];
      if (request.method === 'GET' && url.pathname === '/api/maintenance/status') {
        const maintenance = normalizeMaintenanceConfig(users.users[ADMIN_EMAIL]?.maintenanceConfig);
        const blocked = maintenance.active && Boolean(currentUser) &&
          !isAuthorizedAdministrator(currentUser, email) && !maintenance.allowedEmails.includes(email);
        sendJson(response, 200, { active: maintenance.active, blocked });
        return;
      }

      if (url.pathname === '/api/admin/maintenance' && ['GET', 'POST'].includes(request.method)) {
        if (!currentUser || !isAuthorizedAdministrator(currentUser, email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        if (request.method === 'GET') {
          sendJson(response, 200, normalizeMaintenanceConfig(currentUser.maintenanceConfig));
          return;
        }
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.active !== 'boolean' ||
            !Array.isArray(body.allowedEmails) || body.allowedEmails.length > 500) {
          throw new HttpError(400, 'Confira o estado e a lista de usuários liberados.', 'INVALID_MAINTENANCE_CONFIG');
        }
        const allowedEmails = [...new Set(body.allowedEmails.map(normalizeEmailAddress))];
        if (allowedEmails.some((allowedEmail) => !allowedEmail || !users.users[allowedEmail] ||
            isAuthorizedAdministrator(users.users[allowedEmail], allowedEmail))) {
          throw new HttpError(400, 'A lista contém usuário inexistente ou conta administrativa.', 'INVALID_MAINTENANCE_USERS');
        }
        const maintenance = { active: body.active, allowedEmails };
        const previous = currentUser.maintenanceConfig;
        currentUser.maintenanceConfig = maintenance;
        try {
          await persistUsers(users);
        } catch (error) {
          if (previous === undefined) delete currentUser.maintenanceConfig;
          else currentUser.maintenanceConfig = previous;
          throw error;
        }
        sendJson(response, 200, maintenance);
        return;
      }

      const maintenance = normalizeMaintenanceConfig(users.users[ADMIN_EMAIL]?.maintenanceConfig);
      if (maintenance.active && currentUser && !isAuthorizedAdministrator(currentUser, email) &&
          !maintenance.allowedEmails.includes(email)) {
        throw new HttpError(503, 'O sistema está em manutenção. Tente novamente mais tarde.', 'MAINTENANCE_MODE');
      }

      if (url.pathname === '/api/admin/new-year-campaign' && ['GET', 'POST'].includes(request.method)) {
        if (!currentUser || !isAuthorizedAdministrator(currentUser, email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        if (request.method === 'GET') {
          sendJson(response, 200, { campaign: normalizeNewYearCampaignConfig(users.newYearCampaign) });
          return;
        }
        const body = await readBody(request);
        const validated = validateNewYearCampaignConfig(body, users.users);
        const previous = normalizeNewYearCampaignConfig(users.newYearCampaign);
        const campaign = { ...validated, version: previous.version + 1 };
        await withStoreWrite(async () => {
          if (supabaseStore) {
            await supabaseStore.saveNewYearCampaignConfig(campaign);
            users.newYearCampaign = campaign;
            await saveUsers(users, usersFilePath);
          } else {
            users.newYearCampaign = campaign;
            await writeUsers(users);
          }
        });
        sendJson(response, 200, { campaign });
        return;
      }

      if (url.pathname === '/api/campaigns/new-year-2027' && ['GET', 'POST'].includes(request.method)) {
        if (!currentUser) throw new HttpError(401, 'Entre na conta para continuar.', 'AUTHENTICATION_REQUIRED');
        const campaign = normalizeNewYearCampaignConfig(users.newYearCampaign);
        const update = normalizeDesignerUpdate(users.users[ADMIN_EMAIL]?.designerUpdate);
        const scheduleDue = update.scheduleMode === 'scheduled' && update.scheduledAt !== null && update.scheduledAt <= Date.now();
        const designerAvailable = update.activeForAll || scheduleDue || update.targetedEmails.includes(email);
        const available = designerAvailable || isNewYearCampaignAvailable(campaign, email);
        if (request.method === 'GET') {
          const seen = designerAvailable
            ? currentUser.campaigns?.new_year_2027_seen_date === localCampaignDate()
            : campaign.version > 0
              ? currentUser.campaigns?.new_year_2027_seen_version === campaign.version
              : Boolean(currentUser.campaigns?.new_year_2027_seen);
          sendJson(response, 200, { available, seen, startsAt: campaign.startsAt, version: campaign.version });
          return;
        }
        const body = await readBody(request);
        if (body.seen !== true) throw new HttpError(400, 'Confirmação inválida.', 'INVALID_CAMPAIGN_STATE');
        if (!available) {
          sendJson(response, 200, { seen: false });
          return;
        }
        await withStoreWrite(async () => {
          const latestUsers = await loadCurrentUsers(users);
          const latestUser = latestUsers.users[email];
          if (!latestUser) throw new HttpError(401, 'Conta não encontrada.', 'AUTHENTICATION_REQUIRED');
          latestUser.campaigns = {
            ...(latestUser.campaigns || {}),
            new_year_2027_seen: true,
            new_year_2027_seen_version: campaign.version,
            new_year_2027_seen_date: localCampaignDate()
          };
          latestUsers.users[email] = latestUser;
          await writeUsers(latestUsers);
          users.users[email] = latestUser;
        });
        sendJson(response, 200, { seen: true });
        return;
      }
      const administrator = currentUser && isAuthorizedAdministrator(currentUser, email);
      const recommitmentConfig = users.users[ADMIN_EMAIL]?.recommitmentConfig || null;
      const getRecommitmentStatus = (user) => recommitment.status(
        users.users[ADMIN_EMAIL]?.recommitmentConfig || null,
        (Array.isArray(user.recommitments) ? user.recommitments : []).filter((item) => item && item.kind === 'weekly'),
        recommitmentNow()
      );
      if (currentUser && !administrator && uncertainRecommitmentConfig) {
        throw new HttpError(503, 'Configuração de recompromisso incerta. Reinicie o servidor para sincronizar.',
          'RECOMMITMENT_CONFIG_UNCERTAIN');
      }
      if (currentUser && !administrator &&
          !['/api/state', '/api/account/events', '/api/recommitment', '/api/recommitment/request', '/api/designer-update/status'].includes(url.pathname)) {
        const current = getRecommitmentStatus(currentUser);
        if (current.blocked) {
          throw new HttpError(423, 'Recompromisso pendente. Confirme o pagamento para análise do ADM.',
            'RECOMMITMENT_LOCKED', { recommitment: current });
        }
      }

      if (url.pathname === '/api/admin/recommitment' && ['GET', 'POST'].includes(request.method)) {
        if (!currentUser) throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        if (!administrator) throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        if (request.method === 'POST') {
          const settings = validateRecommitmentSettings(await readBody(request));
          const config = await withStoreWrite(async () => {
            const previous = currentUser.recommitmentConfig || null;
            const next = recommitment.scheduleConfiguration(previous, settings, recommitmentNow());
            try {
              if (supabaseStore) {
                let saved;
                try {
                  saved = await supabaseStore.saveRecommitmentConfig(email, previous, next);
                } catch (error) {
                  if (!error.status || error.status >= 500) uncertainRecommitmentConfig = true;
                  throw error;
                }
                if (!isDeepStrictEqual(saved, next)) {
                  uncertainRecommitmentConfig = true;
                  throw new Error('Configuração salva em formato inesperado.');
                }
                currentUser.recommitmentConfig = saved;
              } else {
                currentUser.recommitmentConfig = next;
                await writeUsers(users);
              }
            } catch (error) {
              if (previous) currentUser.recommitmentConfig = previous;
              else delete currentUser.recommitmentConfig;
              console.error('Falha ao salvar o recompromisso:', error);
              throw new HttpError(503, 'Não foi possível salvar o recompromisso. Verifique o armazenamento e o schema.', 'RECOMMITMENT_STORAGE_FAILED');
            }
            return next;
          });
          for (const client of accountEventClients) client.response.write('data: recompromisso-atualizado\n\n');
          sendJson(response, 200, { config });
        } else {
          const records = Object.entries(users.users).flatMap(([ownerEmail, owner]) =>
            (Array.isArray(owner.recommitments) ? owner.recommitments : [])
              .filter((record) => record && record.kind === 'weekly')
              .map((record) => ({ ...record, email: ownerEmail, name: owner.name || '' })));
          sendJson(response, 200, { config: recommitmentConfig, records });
        }
        return;
      }

      if (url.pathname === '/api/recommitment' && request.method === 'GET') {
        if (!currentUser) throw new HttpError(401, 'Entre na conta para continuar.', 'AUTHENTICATION_REQUIRED');
        sendJson(response, 200, getRecommitmentStatus(currentUser));
        return;
      }

      if (url.pathname === '/api/recommitment/request' && request.method === 'POST') {
        if (!currentUser) throw new HttpError(401, 'Entre na conta para continuar.', 'AUTHENTICATION_REQUIRED');
        const result = await withStoreWrite(async () => {
          const current = getRecommitmentStatus(currentUser);
          if (!current.blocked) throw new HttpError(409, 'Não há recompromisso vencido para confirmar.', 'RECOMMITMENT_NOT_DUE');
          if (current.requestStatus === 'pendente') return current;
          const previous = currentUser.recommitments;
          if (previous != null && !Array.isArray(previous)) throw new Error('Registros de recompromisso inválidos.');
          const records = [...(previous || []), {
            kind: 'weekly', id: randomUUID(), cycle: current.currentCycle,
            amountCents: current.amountCents, status: 'pendente', createdAt: new Date().toISOString()
          }];
          try {
            if (supabaseStore) {
              let saved;
              try {
                saved = await supabaseStore.saveRecommitmentRequest(email, currentUser.accountGeneration, previous || [], records, users.users[ADMIN_EMAIL]?.recommitmentConfig || null);
              } catch (error) {
                markUncertainSupabaseMutation(error);
                throw error;
              }
              if (!isDeepStrictEqual(saved, records)) {
                uncertainSupabaseMutation = true;
                throw new Error('Solicitação salva em formato inesperado.');
              }
            } else {
              currentUser.recommitments = records;
              await writeUsers(users);
            }
            currentUser.recommitments = records;
          } catch (error) {
            if (previous === undefined) delete currentUser.recommitments;
            else currentUser.recommitments = previous;
            console.error('Falha ao solicitar recompromisso:', error);
            throw new HttpError(503, 'Não foi possível enviar a solicitação de recompromisso.', 'RECOMMITMENT_STORAGE_FAILED');
          }
          return getRecommitmentStatus(currentUser);
        });
        sendJson(response, 200, result);
        return;
      }

      if (url.pathname === '/api/admin/recommitment/decision' && request.method === 'POST') {
        if (!currentUser) throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        if (!administrator) throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        const body = await readBody(request);
        const ownerEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!['aprovado', 'rejeitado'].includes(body.decision) || typeof body.id !== 'string') {
          throw new HttpError(400, 'Decisão de recompromisso inválida.', 'INVALID_RECOMMITMENT_DECISION');
        }
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const records = owner && owner.recommitments;
          const record = Array.isArray(records) && records.find((item) => item && item.kind === 'weekly' && item.id === body.id);
          if (!record) throw new HttpError(404, 'Solicitação não encontrada.', 'RECOMMITMENT_NOT_FOUND');
          if (record.status === body.decision) return { duplicate: true };
          if (record.status !== 'pendente') throw new HttpError(409, 'Solicitação já foi decidida.', 'RECOMMITMENT_ALREADY_DECIDED');
          if (!Number.isSafeInteger(record.amountCents) || record.amountCents < 1 || record.amountCents > 999999999) {
            throw new Error('Valor de recompromisso inválido.');
          }
          const timestamp = new Date().toISOString();
          const entry = {
            id: randomUUID(), type: 'entrada', amount_cents: record.amountCents,
            description: `Recompromisso - ${owner.name || 'Usuário'} (${ownerEmail})`.slice(0, 300),
            occurred_at: timestamp, created_at: timestamp, purchase_id: `recommitment:${record.id}`
          };
          const updated = records.map((item) => item === record ? { ...record, status: body.decision, decidedAt: timestamp } : item);
          const previousCash = users.cashPurchaseEntries;
          try {
            if (supabaseStore) {
              let saved;
              try {
                saved = await supabaseStore.decideRecommitment(ownerEmail, owner.accountGeneration, record.id, body.decision, entry);
              } catch (error) {
                markUncertainSupabaseMutation(error);
                throw error;
              }
              if (!saved || !Array.isArray(saved.records) || typeof saved.duplicate !== 'boolean') {
                uncertainSupabaseMutation = true;
                throw new Error('Resposta da decisão inválida.');
              }
              owner.recommitments = saved.records;
              return { duplicate: saved.duplicate };
            }
            if (previousCash !== undefined && !Array.isArray(previousCash)) throw new Error('Lançamentos automáticos inválidos.');
            owner.recommitments = updated;
            if (body.decision === 'aprovado') users.cashPurchaseEntries = [...(previousCash || []), entry];
            await writeUsers(users);
            return { duplicate: false };
          } catch (error) {
            owner.recommitments = records;
            if (previousCash === undefined) delete users.cashPurchaseEntries;
            else users.cashPurchaseEntries = previousCash;
            console.error('Falha ao decidir recompromisso e registrar no caixa:', error);
            throw new HttpError(503, 'Não foi possível decidir o recompromisso e atualizar o caixa.', 'RECOMMITMENT_STORAGE_FAILED');
          }
        });
        notifyAutomaticChange(ownerEmail);
        if (!result.duplicate && body.decision === 'aprovado') requestAutomaticProcessing(users);
        sendJson(response, 200, result);
        return;
      }

      const manualResetRoute = url.pathname.match(/^\/api\/admin\/password-resets(?:\/([\w-]+)(?:\/(mark-sent|regenerate))?)?$/);
      if (manualResetRoute) {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const [, resetId, action] = manualResetRoute;
        const publicReset = (item) => {
          const user = users.users[item.email];
          const expired = item.status !== 'usado' && item.expiresAt <= Date.now();
          return {
            id: item.id,
            name: user ? user.name : '',
            email: item.email,
            phone: user && typeof user.phone === 'string' ? user.phone.replace(/\D/g, '') : '',
            code: item.status === 'usado' ? '' : item.code,
            status: item.status,
            expired,
            createdAt: item.createdAt,
            expiresAt: item.expiresAt
          };
        };
        if (!resetId && request.method === 'GET') {
          const resets = await withStoreWrite(() => loadManualResets());
          response.setHeader('Cache-Control', 'no-store');
          sendJson(response, 200, { resets: resets.slice().reverse().map(publicReset) });
          return;
        }
        if (resetId && !action && request.method === 'DELETE') {
          await withStoreWrite(async () => {
            const resets = await loadManualResets();
            const index = resets.findIndex((entry) => entry.id === resetId);
            if (index === -1) throw new HttpError(404, 'Pedido não encontrado.', 'PASSWORD_RESET_NOT_FOUND');
            resets.splice(index, 1);
            await saveManualResets(resets);
          });
          sendJson(response, 200, { deleted: true });
          return;
        }
        if (resetId && action && request.method === 'POST') {
          const item = await withStoreWrite(async () => {
            const resets = await loadManualResets();
            const found = resets.find((entry) => entry.id === resetId);
            if (!found) throw new HttpError(404, 'Pedido não encontrado.', 'PASSWORD_RESET_NOT_FOUND');
            if (found.status === 'usado') throw new HttpError(409, 'Código já utilizado.', 'PASSWORD_RESET_USED');
            if (action === 'mark-sent') {
              found.status = 'enviado';
            } else {
              Object.assign(found, createManualReset(found.email, users.users[found.email] || {}, Date.now()), { id: found.id });
            }
            await saveManualResets(resets);
            return found;
          });
          sendJson(response, 200, { reset: publicReset(item) });
          return;
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/support-whatsapp') {
        let number;
        try {
          number = supabaseStore ? await supabaseStore.loadSupportWhatsapp() : (users.supportWhatsapp === undefined ? '' : users.supportWhatsapp);
          if (number !== '' && (typeof number !== 'string' || !/^[1-9]\d{7,14}$/.test(number))) {
            throw new Error('Número de WhatsApp armazenado inválido.');
          }
        } catch (error) {
          console.error('Falha ao carregar o WhatsApp de suporte:', error);
          throw new HttpError(503, 'Não foi possível carregar o WhatsApp de suporte.', 'SUPPORT_WHATSAPP_STORAGE_FAILED');
        }
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, { number });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/support-whatsapp') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const number = validateSupportWhatsapp(body && body.number);
        await withStoreWrite(async () => {
          const previous = users.supportWhatsapp;
          try {
            if (supabaseStore) await supabaseStore.saveSupportWhatsapp(number);
            else {
              users.supportWhatsapp = number;
              await saveUsers(users, usersFilePath);
            }
          } catch (error) {
            users.supportWhatsapp = previous;
            console.error('Falha ao salvar o WhatsApp de suporte:', error);
            throw new HttpError(503, 'Não foi possível salvar o WhatsApp de suporte.', 'SUPPORT_WHATSAPP_STORAGE_FAILED');
          }
        });
        sendJson(response, 200, { number });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/app-download') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na sua conta para continuar.', 'AUTHENTICATION_REQUIRED');
        }
        sendJson(response, 200, { url: users.appDownloadUrl || '' });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/app-download') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const downloadUrl = validateAppDownloadUrl(body.url);
        await withStoreWrite(async () => {
          const previousUrl = users.appDownloadUrl;
          users.appDownloadUrl = downloadUrl;
          try {
            if (supabaseStore) await supabaseStore.saveAppDownloadUrl(downloadUrl);
            else await saveUsers(users, usersFilePath);
          } catch (error) {
            users.appDownloadUrl = previousUrl;
            console.error('Falha ao salvar o link de download do aplicativo:', error);
            throw new HttpError(503, 'Não foi possível salvar o link do aplicativo. Tente novamente.', 'APP_DOWNLOAD_STORAGE_FAILED');
          }
        });
        sendJson(response, 200, { url: downloadUrl });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/referrals') {
        const user = email && users.users[email];
        if (!user) throw new HttpError(401, 'Entre na sua conta para ver suas indicações.', 'AUTHENTICATION_REQUIRED');
        if (!user.referralCode || !user.referralSlug) {
          await withStoreWrite(async () => {
            const previousCode = user.referralCode;
            const previousSlug = user.referralSlug;
            if (!user.referralCode) user.referralCode = createReferralCode(users);
            if (!user.referralSlug) user.referralSlug = createReferralSlug(users, user);
            try {
              await writeUsers(users);
            } catch (error) {
              user.referralCode = previousCode;
              user.referralSlug = previousSlug;
              if (previousCode === undefined) delete user.referralCode;
              if (previousSlug === undefined) delete user.referralSlug;
              throw getUserStoreWriteError(error, 'salvar o código de indicação');
            }
          });
        }
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, {
          referralLink: `/register/${encodeURIComponent(user.referralSlug)}`,
          referrals: getReferralUsers(users, email, user).map(maskReferral)
        });
        return;
      }

      const cashAdjustment = request.method === 'POST' && url.pathname === '/api/admin/cash/adjustment';
      if ((['GET', 'POST'].includes(request.method) && url.pathname === '/api/admin/cash') || cashAdjustment) {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        let entry = null;
        let adjustmentCycle = 'general';
        if (request.method === 'POST') {
          if (cashAdjustment && !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
            throw new HttpError(400, 'Envie o ajuste em JSON.', 'INVALID_CASH_ENTRY');
          }
          const body = await readBody(request);
          if (cashAdjustment) {
            if (!body || !['general', 'ten'].includes(body.cycle) ||
                typeof body.description !== 'string' || !body.description.trim()) {
              throw new HttpError(400, 'Informe o destino e o motivo do ajuste.', 'INVALID_CASH_ENTRY');
            }
            const prefix = `Ajuste de caixa — ADM ${email} — `;
            const description = prefix + body.description.trim();
            if (description.length > 280) {
              throw new HttpError(400, 'O motivo do ajuste é muito longo.', 'INVALID_CASH_ENTRY');
            }
            adjustmentCycle = body.cycle;
            entry = validateCashEntry({ ...body, description, occurredAt: new Date().toISOString() });
          } else {
            entry = validateCashEntry(body);
          }
        }
        try {
          const cash = await withStoreWrite(async () => {
            if (supabaseStore) {
              if (entry) {
                if (cashAdjustment && adjustmentCycle === 'ten') {
                  const current = await supabaseStore.loadCash();
                  if (!current.tenSeparated) {
                    throw new HttpError(409, 'A reserva de R$ 10 ainda não está separada.', 'CASH_TEN_NOT_SEPARATED');
                  }
                  entry.cycle_unit_value = 10;
                }
                try {
                  await supabaseStore.saveCash(entry);
                } catch (error) {
                  if (error.code === '55P03') {
                    throw new HttpError(409, 'Caixa em processamento. Tente novamente.', 'CASH_BUSY');
                  }
                  if (isRetroReserveConflict(error)) {
                    throw new HttpError(409, 'A saída consumiria a reserva da retroalimentação.', 'MANUAL_QUEUE_RESERVE_PROTECTED');
                  }
                  if (cashAdjustment) markUncertainSupabaseMutation(error);
                  throw error;
                }
                return null;
              }
              return supabaseStore.loadCash();
            }
            if (users.cashHistoryInUsers !== undefined && typeof users.cashHistoryInUsers !== 'boolean') {
              throw new Error('Configuração do histórico do caixa inválida.');
            }
            const storedEntries = users.cashHistoryInUsers ? [] : await loadCashEntries(cashFilePath);
            if (entry) {
              if (entry.type === 'saida') {
                const current = await localCashBalances(users);
                if (localCashConsumesReserve(current, entry.amount_cents, cashAdjustment && adjustmentCycle === 'ten')) {
                  throw new HttpError(409, 'A saída consumiria a reserva da retroalimentação.', 'MANUAL_QUEUE_RESERVE_PROTECTED');
                }
              }
              if (cashAdjustment && adjustmentCycle === 'ten') {
                if (!getLocalTenCash(users).tenSeparated) {
                  throw new HttpError(409, 'A reserva de R$ 10 ainda não está separada.', 'CASH_TEN_NOT_SEPARATED');
                }
                tagLocalTenCash(users, entry, 10);
              }
              if (users.cashHistoryInUsers || (cashAdjustment && adjustmentCycle === 'ten')) {
                const previous = users.cashPurchaseEntries;
                if (!Array.isArray(previous) && (users.cashHistoryInUsers || previous !== undefined)) {
                  throw new Error('Lançamentos automáticos inválidos.');
                }
                users.cashPurchaseEntries = [...(previous || []), entry];
                try {
                  await writeUsers(users);
                } catch (error) {
                  if (previous === undefined) delete users.cashPurchaseEntries;
                  else users.cashPurchaseEntries = previous;
                  throw error;
                }
                return null;
              }
              storedEntries.push(entry);
              const temporaryPath = `${cashFilePath}.tmp`;
              await fs.writeFile(temporaryPath, JSON.stringify(storedEntries, null, 2), 'utf8');
              await fs.rename(temporaryPath, cashFilePath);
              return null;
            }
            const automaticEntries = users.cashPurchaseEntries || [];
            if (!Array.isArray(automaticEntries)) throw new Error('Lançamentos automáticos inválidos.');
            const allEntries = storedEntries.concat(automaticEntries);
            const totals = allEntries.reduce((total, item) => {
              if (!item || !Number.isSafeInteger(item.amount_cents) || item.amount_cents < 1 ||
                  !['entrada', 'saida'].includes(item.type)) {
                throw new Error('Lançamento do caixa inválido.');
              }
              if (item.type === 'entrada') total.entries += BigInt(item.amount_cents);
              else total.exits += BigInt(item.amount_cents);
              return total;
            }, { entries: 0n, exits: 0n });
            if (users.cashAutomaticEnabled !== undefined && typeof users.cashAutomaticEnabled !== 'boolean') {
              throw new Error('Configuração do caixa inválida.');
            }
            const entries = allEntries.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 100);
            return { entries, totalEntriesCents: totals.entries.toString(), totalExitsCents: totals.exits.toString(),
              automaticEnabled: users.cashAutomaticEnabled === true, ...getLocalTenCash(users, automaticEntries) };
          });
          if (entry) requestAutomaticProcessing(users);
          sendJson(response, entry ? 201 : 200, entry ? { entry } : { ...cash, automaticStatus, automaticTenStatus });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          console.error('Falha ao acessar o armazenamento do caixa:', error);
          if (cashAdjustment && uncertainSupabaseMutation) {
            throw new HttpError(503, 'Resultado do ajuste incerto. Reinicie o servidor e confira o histórico antes de tentar novamente.', 'CASH_ADJUSTMENT_UNCERTAIN');
          }
          throw new HttpError(503, 'Não foi possível acessar o caixa. Verifique o armazenamento e tente novamente.', 'CASH_STORAGE_FAILED');
        }
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cash/reset-tests') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
          throw new HttpError(400, 'Confirmação do reset inválida.', 'INVALID_TEST_RESET');
        }
        const body = await readBody(request);
        if (!body || body.confirm !== true) {
          throw new HttpError(400, 'Confirmação do reset inválida.', 'INVALID_TEST_RESET');
        }
        let resetCommitted = false;
        try {
          await withStoreWrite(async () => {
            const nextStates = Object.fromEntries(Object.entries(users.users).map(([userEmail, user]) =>
              [userEmail, resetTestState(user.state, isAuthorizedAdministrator(user, userEmail))]
            ));
            if (supabaseStore) {
              let saved;
              try {
                saved = await supabaseStore.resetTestData();
              } catch (error) {
                markUncertainSupabaseMutation(error);
                throw error;
              }
              resetCommitted = true;
              if (!saved || !saved.states || typeof saved.states !== 'object' || Array.isArray(saved.states) ||
                  !isDeepStrictEqual(Object.keys(saved.states).sort(), Object.keys(nextStates).sort()) ||
                  Object.entries(saved.states).some(([userEmail, state]) => !state || typeof state !== 'object' ||
                    Array.isArray(state) || ['positionPurchases', 'cycleReentries', 'cycleDeletions', 'positions', 'dailyPositionPurchases']
                      .some((key) => !Array.isArray(state[key]) || state[key].length !== 0) ||
                    state.needsNextCycle !== false || Object.hasOwn(state, 'manualCycleBlock') ||
                    Object.hasOwn(state, 'creditCycles') ||
                    (!isAuthorizedAdministrator(users.users[userEmail], userEmail) && state.balance !== 0))) {
                uncertainSupabaseMutation = true;
                throw new Error('Resposta inválida do reset no Supabase.');
              }
              for (const [userEmail, state] of Object.entries(saved.states)) users.users[userEmail].state = state;
              users.cashPurchaseEntries = [];
              users.cashHistoryInUsers = true;
              await saveUsers(users, usersFilePath);
            } else {
              const nextUsers = Object.fromEntries(Object.entries(users.users).map(([userEmail, user]) =>
                [userEmail, { ...user, state: nextStates[userEmail] }]
              ));
              const nextTenCash = users.cashTen === undefined ? undefined : { ...users.cashTen, startIndex: 0 };
              await saveUsers({ ...users, users: nextUsers, cashPurchaseEntries: [], cashHistoryInUsers: true,
                ...(nextTenCash ? { cashTen: nextTenCash } : {}) }, usersFilePath);
              for (const [userEmail, state] of Object.entries(nextStates)) users.users[userEmail].state = state;
              users.cashPurchaseEntries = [];
              users.cashHistoryInUsers = true;
              if (nextTenCash) users.cashTen = nextTenCash;
              resetCommitted = true;
            }
            const temporaryPath = `${cashFilePath}.tmp`;
            await fs.writeFile(temporaryPath, '[]', 'utf8');
            await fs.rename(temporaryPath, cashFilePath);
          });
        } catch (error) {
          console.error('Falha ao zerar os dados de teste:', error);
          if (resetCommitted) {
            throw new HttpError(503, 'O reset foi aplicado, mas a finalização falhou. Verifique o armazenamento antes de continuar.', 'TEST_RESET_INCOMPLETE');
          }
          if (uncertainSupabaseMutation) {
            throw new HttpError(503, 'Resultado do reset incerto. Reinicie o servidor para sincronizar o Supabase.', 'TEST_RESET_UNCERTAIN');
          }
          throw new HttpError(503, `Não foi possível zerar os dados de teste. Verifique o armazenamento.${supabaseResetHint(error)}`, 'TEST_RESET_FAILED');
        } finally {
          if (resetCommitted && !uncertainSupabaseMutation) {
            for (const client of queueEventClients) {
              if (!readSession(client.request, authenticatedSessions)) client.response.end();
              else client.response.write('data: fila-atualizada\n\n');
            }
            for (const client of accountEventClients) {
              if (!readSession(client.request, authenticatedSessions)) client.response.end();
              else client.response.write('data: bloqueio-atualizado\n\n');
            }
            requestAutomaticProcessing(users);
          }
        }
        sendJson(response, 200, { reset: true });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cash/automatic') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        if (!body || typeof body.enabled !== 'boolean') {
          throw new HttpError(400, 'Configuração do modo automático inválida.', 'INVALID_CASH_AUTOMATIC');
        }
        try {
          await withStoreWrite(async () => {
            if (supabaseStore) {
              await supabaseStore.setCashAutomatic(body.enabled);
            } else {
              const previous = users.cashAutomaticEnabled;
              users.cashAutomaticEnabled = body.enabled;
              try {
                await writeUsers(users);
              } catch (error) {
                if (previous === undefined) delete users.cashAutomaticEnabled;
                else users.cashAutomaticEnabled = previous;
                throw error;
              }
            }
          });
        } catch (error) {
          console.error('Falha ao salvar o modo automático do caixa:', error);
          throw new HttpError(503, 'Não foi possível salvar o modo automático do caixa.', 'CASH_STORAGE_FAILED');
        }
        requestAutomaticProcessing(users);
        sendJson(response, 200, { automaticEnabled: body.enabled });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cash/automatic-ten') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        if (!body || typeof body.enabled !== 'boolean') {
          throw new HttpError(400, 'Configuração do modo automático de R$ 10 inválida.', 'INVALID_CASH_AUTOMATIC');
        }
        try {
          await withStoreWrite(async () => {
            if (supabaseStore) {
              try {
                await supabaseStore.setTenCashAutomatic(body.enabled);
              } catch (error) {
                markUncertainSupabaseMutation(error);
                throw error;
              }
            } else {
              getLocalTenCash(users);
              if (!body.enabled && users.cashTen === undefined) {
                throw new HttpError(400, 'Ative a separação antes de desativar o automático.', 'TEN_CASH_NOT_SEPARATED');
              }
              const previous = users.cashTen;
              users.cashTen = {
                enabled: body.enabled,
                startIndex: previous ? previous.startIndex : (users.cashPurchaseEntries || []).length
              };
              try {
                await writeUsers(users);
              } catch (error) {
                if (previous === undefined) delete users.cashTen;
                else users.cashTen = previous;
                throw error;
              }
            }
          });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          console.error('Falha ao salvar o modo automático de R$ 10:', error);
          throw new HttpError(503, 'Não foi possível salvar o automático de R$ 10. Verifique a migração e o armazenamento.', 'CASH_TEN_STORAGE_FAILED');
        }
        requestAutomaticProcessing(users);
        sendJson(response, 200, { tenSeparated: true, tenAutomaticEnabled: body.enabled });
        return;
      }

      if (['GET', 'POST'].includes(request.method) && url.pathname === '/api/admin/referral-bonus') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = request.method === 'POST' ? await readBody(request) : null;
        if (request.method === 'POST' && (!body || typeof body.enabled !== 'boolean')) {
          throw new HttpError(400, 'Configuração do bônus inválida.', 'INVALID_REFERRAL_BONUS');
        }
        let enabled;
        try {
          enabled = await withStoreWrite(async () => {
            if (supabaseStore) {
              if (body) await supabaseStore.setReferralBonus(body.enabled);
              return body ? body.enabled : supabaseStore.getReferralBonus();
            }
            if (users.referralBonusEnabled !== undefined && typeof users.referralBonusEnabled !== 'boolean') {
              throw new Error('Configuração do bônus de indicação inválida.');
            }
            if (body) {
              const previous = users.referralBonusEnabled;
              users.referralBonusEnabled = body.enabled;
              try {
                await writeUsers(users);
              } catch (error) {
                if (previous === undefined) delete users.referralBonusEnabled;
                else users.referralBonusEnabled = previous;
                throw error;
              }
            }
            return users.referralBonusEnabled === true;
          });
        } catch (error) {
          console.error('Falha ao acessar a configuração do bônus de indicação:', error);
          throw new HttpError(503, 'Não foi possível acessar o bônus de indicação. Verifique o armazenamento e o script supabase-bonus-indicacao.sql.', 'REFERRAL_BONUS_STORAGE_FAILED');
        }
        sendJson(response, 200, { enabled });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/payment-plans') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        let paymentPlans;
        if (body.checkoutPlans !== undefined) {
          if (!body.checkoutPlans || typeof body.checkoutPlans !== 'object' || Array.isArray(body.checkoutPlans) ||
              Object.keys(body.checkoutPlans).length !== Object.keys(CHECKOUT_PLANS).length ||
              Object.keys(CHECKOUT_PLANS).some((key) => !Object.hasOwn(body.checkoutPlans, key) ||
                !isValidCheckoutUrl(body.checkoutPlans[key]))) {
            throw new HttpError(400, 'Informe links de checkout válidos iniciados por http:// ou https://.', 'INVALID_PAYMENT_PLAN');
          }
        } else {
          paymentPlans = validatePaymentPlans(body.paymentPlans);
        }
        await withStoreWrite(async () => {
          if (body.checkoutPlans !== undefined) {
            paymentPlans = Object.fromEntries(Object.entries(users.paymentPlans).map(([amount, plan]) => [amount, { ...plan }]));
            for (const [key, [amount, field]] of Object.entries(CHECKOUT_PLANS)) {
              if (!paymentPlans[amount]) paymentPlans[amount] = { qrCodeSrc: '', copyPasteCode: '' };
              paymentPlans[amount][field] = body.checkoutPlans[key].trim();
            }
          } else {
            for (const [amount, plan] of Object.entries(paymentPlans)) {
              const previous = users.paymentPlans[amount];
              if (previous) {
                for (const field of ['checkout_url', 'checkout_url_10']) {
                  if (Object.hasOwn(previous, field)) plan[field] = previous[field];
                }
              }
            }
          }
          if (!Object.hasOwn(paymentPlans, 30) && users.paymentPlans[30]) {
            paymentPlans[30] = users.paymentPlans[30];
          }
          for (const user of Object.values(users.users)) {
            const lock = getDepositLock(user.state);
            if (lock.active && lock.kind === 'manual' &&
                !hasPaymentForPosition(paymentPlans, lock.unitValue, lock.quantity)) {
              throw new HttpError(409, `Mantenha o pagamento de R$ ${lock.amount} configurado enquanto houver usuário bloqueado.`, 'CYCLE_BLOCK_PIX_REQUIRED');
            }
          }
          const previousPaymentPlans = users.paymentPlans;
          users.paymentPlans = paymentPlans;
          try {
            await writePaymentPlans(users);
          } catch (error) {
            users.paymentPlans = previousPaymentPlans;
            console.error('Falha ao salvar configurações Pix no armazenamento configurado:', error);
            throw new HttpError(
              503,
              'Não foi possível salvar as configurações Pix. Verifique a conexão e se a tabela Supabase está criada com as colunas setting_name, setting_value e updated_at.',
              'PIX_CONFIG_STORAGE_FAILED'
            );
          }
        });
        requestAutomaticProcessing(users);
        sendJson(response, 200, {
          paymentPlans: PAYMENT_PLAN_AMOUNTS.map((amount) => ({
            unitValue: amount,
            ...paymentPlans[amount],
            qrCodeConfigured: Boolean(paymentPlans[amount].qrCodeSrc),
            copyPasteConfigured: Boolean(paymentPlans[amount].copyPasteCode)
          })),
          extraPaymentPlans: getExtraPaymentPlans(users, (() => {
            const cycleQueueList = { 5: [], 10: [] };
            buildQueues(users, cycleQueueList);
            return cycleQueueList;
          })())
        });
        return;
      }

      if (request.method === 'DELETE' && url.pathname === '/api/admin/purchases/history') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = typeof body.email === 'string' ? normalizeEmailAddress(body.email) : '';
        const purchaseId = body.id;
        if (!ownerEmail || ownerEmail.length > 254 || typeof purchaseId !== 'string' ||
            !purchaseId.trim() || purchaseId.length > 128) {
          throw new HttpError(400, 'Identificador da compra inválido.', 'INVALID_PURCHASE_ID');
        }
        await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const purchases = owner?.state?.positionPurchases;
          const matches = Array.isArray(purchases) ? purchases.filter((item) => item && item.id === purchaseId) : [];
          if (matches.length !== 1 || matches[0].source === 'referral_bonus' ||
              !['aprovado', 'rejeitado'].includes(matches[0].status) ||
              ![5, 10].includes(matches[0].unitValue) || !Number.isInteger(matches[0].quantity) || matches[0].quantity <= 0 ||
              (Array.isArray(owner.deletedPurchaseHistoryIds) && owner.deletedPurchaseHistoryIds.includes(purchaseId))) {
            throw new HttpError(404, 'Compra processada não encontrada.', 'PURCHASE_HISTORY_NOT_FOUND');
          }
          if (owner.deletedPurchaseHistoryIds !== undefined && !Array.isArray(owner.deletedPurchaseHistoryIds)) {
            throw new Error('Histórico administrativo inválido.');
          }
          const previous = owner.deletedPurchaseHistoryIds;
          if (supabaseStore) {
            try {
              owner.deletedPurchaseHistoryIds = await supabaseStore.deletePurchaseHistory(ownerEmail, owner.accountGeneration, purchaseId);
            } catch (error) {
              if (error instanceof HttpError) throw error;
              console.error('Falha ao excluir registro do histórico administrativo:', error);
              throw new HttpError(503, 'Não foi possível excluir o registro do histórico.', 'PURCHASE_HISTORY_STORAGE_FAILED');
            }
            try {
              await saveUsers(users, usersFilePath);
            } catch (error) {
              console.error('Histórico salvo no Supabase, mas a cópia local falhou:', error);
            }
          } else {
            owner.deletedPurchaseHistoryIds = [...(previous || []), purchaseId];
            try {
              await saveUsers(users, usersFilePath);
            } catch (error) {
              if (previous === undefined) delete owner.deletedPurchaseHistoryIds;
              else owner.deletedPurchaseHistoryIds = previous;
              console.error('Falha ao excluir registro do histórico administrativo:', error);
              throw new HttpError(503, 'Não foi possível excluir o registro do histórico.', 'PURCHASE_HISTORY_STORAGE_FAILED');
            }
          }
        });
        sendJson(response, 200, { deleted: true });
        return;
      }

      const purchaseStatusMatch = url.pathname.match(/^\/api\/admin\/purchases\/([^/]+)\/status$/);
      if (request.method === 'POST' && purchaseStatusMatch) {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const purchaseId = decodeURIComponent(purchaseStatusMatch[1]);
        const body = await readBody(request);
        if (!['aprovado', 'rejeitado'].includes(body.status)) {
          throw new HttpError(400, 'Status inválido.', 'INVALID_PURCHASE_STATUS');
        }
        let found = null;
        let owner = null;
        let ownerEmail = null;
        let awardedReferralEmail = null;
        let purchaseChanged = false;
        await withStoreWrite(async () => {
          for (const [userEmail, user] of Object.entries(users.users)) {
            const purchase = Array.isArray(user.state && user.state.positionPurchases)
              ? user.state.positionPurchases.find((item) => item.id === purchaseId)
              : null;
            if (purchase) {
              found = purchase;
              owner = user;
              ownerEmail = userEmail;
              break;
            }
          }
          if (!found) {
            throw new HttpError(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
          }
          if (found.source === 'referral_bonus') {
            throw new HttpError(400, 'A posição bônus não é uma compra.', 'INVALID_PURCHASE_STATUS');
          }
          const previousStatus = found.status || 'pendente';
          if (!supabaseStore && users.cashTen !== undefined) getLocalTenCash(users);
          const newStatus = body.status;
          if (found.cycleUnlockBlockId && ['aprovado', 'rejeitado'].includes(previousStatus) &&
              newStatus !== previousStatus) {
            throw new HttpError(409, 'Esta solicitação já foi decidida.', 'CYCLE_CHECKOUT_DECIDED');
          }
          if (found.cycleUnlockBlockId && newStatus === 'aprovado' && previousStatus !== 'aprovado') {
            const block = owner.state.manualCycleBlock;
            if (!block || block.active !== true || block.id !== found.cycleUnlockBlockId ||
                found.unitValue !== 5 || found.quantity !== 1 || found.paymentQuantity !== block.quantity) {
              throw new HttpError(409, 'O bloqueio vinculado à solicitação foi alterado.', 'CYCLE_BLOCK_CHANGED');
            }
          }
          const markConsolidated = newStatus === 'aprovado' && previousStatus !== 'aprovado' &&
            found.unitValue === 5 && Number.isInteger(found.quantity) && found.quantity >= 1 && found.quantity <= 3 &&
            found.everApproved !== true && found.referralFirstActivation !== true &&
            (found.cycleApprovals === undefined || (Array.isArray(found.cycleApprovals) && found.cycleApprovals.length === 0));
          if (markConsolidated && found.quantity > 1 && supabaseStore) {
            try {
              await supabaseStore.checkConsolidatedQueueFeature();
            } catch (error) {
              console.error('Migração da fila consolidada indisponível:', error);
              throw new HttpError(503, 'Aplique a migração da fila consolidada antes de aprovar a compra.', 'CONSOLIDATED_QUEUE_MIGRATION_REQUIRED');
            }
          }
          const purchaseTotal = found.unitValue * (found.cycleUnlockBlockId ? found.paymentQuantity : found.quantity);
          const previousBalance = owner.state.balance;
          const previousApprovedAt = found.approvedAt;
          const previousBalanceCredited = found.balanceCredited;
          const previousNeedsNextCycle = owner.state.needsNextCycle;
          const previousManualBlock = owner.state.manualCycleBlock;
          const previousCycleDeletions = owner.state.cycleDeletions;
          const previousSingleCycleSlot = found.singleCycleSlot;
          const previousConsolidatedQueue = found.consolidatedQueue;
          const previousQueueOrigin = found.queueOrigin;
          const previousCycleRestartQueue = found.cycleRestartQueue;
          const previousCycleRestartQuantity = found.cycleRestartQuantity;
          const previousFirstActivation = found.referralFirstActivation;
          const previousEverApproved = found.everApproved;
          let bonusOwner;
          let previousBonusPurchases;
          let bonusPurchase;
          let setFirstActivation = false;
          const currentBalance = Number(previousBalance) || 0;
          if (previousStatus !== newStatus) {
            let cashEntry;
            if (newStatus === 'aprovado') {
              if (!supabaseStore && owner.referredBy && users.referralBonusEnabled !== undefined &&
                  typeof users.referralBonusEnabled !== 'boolean') {
                throw new Error('Configuração do bônus de indicação inválida.');
              }
              if (!supabaseStore && owner.referredBy && users.cashPurchaseEntries !== undefined &&
                  !Array.isArray(users.cashPurchaseEntries)) {
                throw new Error('Lançamentos automáticos inválidos.');
              }
              if (![5, 10].includes(found.unitValue) || !Number.isSafeInteger(found.quantity) ||
                  found.quantity < 1 || !Number.isSafeInteger(purchaseTotal * 100) || purchaseTotal * 100 > 999999999) {
                throw new HttpError(400, 'Valor ou quantidade da compra inválidos para o caixa.', 'INVALID_PURCHASE_CASH_AMOUNT');
              }
              let latestApproval = 0;
              for (const user of Object.values(users.users)) {
                const purchases = Array.isArray(user.state?.positionPurchases)
                  ? user.state.positionPurchases
                  : [];
                for (const purchase of purchases) {
                  if (purchase.status === 'aprovado') {
                    latestApproval = Math.max(latestApproval, Number(purchase.approvedAt) || 0);
                  }
                }
                for (const entry of getCycleReentries(user.state || {})) {
                  latestApproval = Math.max(latestApproval, entry.approvedAt);
                }
              }
              found.balanceCredited = false;
              if (found.unitValue === 5 && found.queueOrigin === undefined && !found.cycleUnlockBlockId) {
                found.queueOrigin = 'initial';
              }
              if (markConsolidated) found.consolidatedQueue = true;
              found.approvedAt = Math.max(Date.now(), latestApproval + 1);
              const wasApproved = (purchase) => purchase.status === 'aprovado' ||
                purchase.everApproved === true || purchase.referralFirstActivation === true ||
                (users.cashPurchaseEntries || []).some((entry) => entry.purchase_id === purchase.id);
              if (!supabaseStore && owner.referredBy && !found.everApproved &&
                  !found.referralFirstActivation && !wasApproved(found) &&
                  !owner.state.positionPurchases.some((purchase) =>
                    purchase !== found && purchase.source !== 'referral_bonus' && wasApproved(purchase))) {
                setFirstActivation = true;
                const referrer = users.users[owner.referredBy];
                const referrerPurchases = referrer && referrer.state && referrer.state.positionPurchases;
                const referredUserId = getReferredUserId(owner, ownerEmail);
                if (users.referralBonusEnabled === true && referrer && referrer !== owner &&
                    Array.isArray(referrerPurchases) && referrerPurchases.some(isActiveReferralPurchase) &&
                    !referrerPurchases.some((purchase) => purchase && purchase.source === 'referral_bonus' &&
                      purchase.referredUserId === referredUserId)) {
                  if (!Number.isSafeInteger(found.approvedAt + 1)) throw new Error('Ordem da fila inválida.');
                  bonusOwner = referrer;
                  previousBonusPurchases = referrerPurchases;
                  bonusPurchase = {
                    id: randomUUID(), date: getPositionDay(new Date()), unitValue: 5, quantity: 1,
                    status: 'aprovado', balanceCredited: false, approvedAt: found.approvedAt + 1,
                    source: 'referral_bonus', referredUserId
                  };
                }
              }
              if (owner.state.needsNextCycle === true) {
                const required = getDepositRequirement({
                  ...owner.state,
                  positionPurchases: owner.state.positionPurchases.filter((item) => item.id !== found.id)
                });
                if (found.unitValue === required.unitValue && found.quantity === required.quantity) {
                  owner.state.needsNextCycle = false;
                }
              }
              const lock = getDepositLock(owner.state);
              if (lock.active && lock.kind === 'manual' &&
                  found.unitValue === lock.unitValue &&
                  (found.cycleUnlockBlockId
                    ? found.cycleUnlockBlockId === previousManualBlock.id && found.paymentQuantity === lock.quantity
                    : found.quantity === lock.quantity && !previousManualBlock.id.startsWith('stage3:'))) {
                owner.state.manualCycleBlock = { ...previousManualBlock, active: false };
                if (found.cycleUnlockBlockId) {
                  found.cycleRestartQueue = true;
                  found.cycleRestartQuantity = found.paymentQuantity;
                }
                if (found.unitValue === 10) {
                  const deletion = {
                    sourceType: previousManualBlock.sourceType, sourceId: previousManualBlock.sourceId,
                    positionIndex: previousManualBlock.positionIndex, approvedAt: previousManualBlock.approvedAt
                  };
                  const deletions = getCycleDeletions(owner.state);
                  if (!isCycleDeleted(owner.state, deletion.sourceType, deletion.sourceId, deletion.positionIndex, deletion.approvedAt)) {
                    owner.state.cycleDeletions = [...deletions, deletion];
                  }
                  found.singleCycleSlot = true;
                }
              }
              const now = new Date().toISOString();
              cashEntry = {
                id: randomUUID(),
                type: 'entrada',
                amount_cents: purchaseTotal * 100,
                description: `Aprovação de compra de posições de R$ ${found.unitValue} - ${owner.name || 'Usuário'} (${ownerEmail})`.slice(0, 300),
                occurred_at: now,
                created_at: now,
                purchase_id: purchaseId
              };
              if (!supabaseStore) tagLocalTenCash(users, cashEntry, found.unitValue);
            } else if (previousStatus === 'aprovado') {
              found.everApproved = true;
              if (found.balanceCredited !== false) owner.state.balance = currentBalance - purchaseTotal;
              delete found.approvedAt;
              if (previousNeedsNextCycle === false) owner.state.needsNextCycle = false;
            }
            found.status = newStatus;
            const previousCashEntries = users.cashPurchaseEntries;
            try {
              if (setFirstActivation) found.referralFirstActivation = true;
              if (bonusPurchase) bonusOwner.state.positionPurchases = [...previousBonusPurchases, bonusPurchase];
              if (cashEntry && supabaseStore) {
                let saved;
                const bonusId = owner.referredBy ? randomUUID() : null;
                try {
                  saved = owner.referredBy
                    ? await supabaseStore.approveReferredPurchase(ownerEmail, purchaseId, previousStatus, previousBalance, owner.state.balance, found.approvedAt, cashEntry, bonusId)
                    : await supabaseStore.approvePurchase(ownerEmail, purchaseId, previousStatus, previousBalance, owner.state.balance, found.approvedAt, cashEntry);
                } catch (error) {
                  markUncertainSupabaseMutation(error);
                  throw error;
                }
                if (!saved || typeof saved.clearNextCycle !== 'boolean' ||
                    !isDeepStrictEqual(saved.block || null, owner.state.manualCycleBlock || null) ||
                    saved.clearNextCycle !== (previousNeedsNextCycle === true && owner.state.needsNextCycle === false) ||
                    (found.singleCycleSlot === true && !isDeepStrictEqual(saved.cycleDeletions, owner.state.cycleDeletions))) {
                  uncertainSupabaseMutation = true;
                  throw new Error('Resposta inválida da aprovação e desbloqueio.');
                }
                if (owner.referredBy) {
                  if (typeof saved.referralHandled !== 'boolean' ||
                      (saved.bonus === null && saved.referrerEmail !== null) ||
                      (saved.bonus !== null && (!saved.bonus || saved.referrerEmail !== owner.referredBy ||
                        !saved.referralHandled ||
                        !users.users[saved.referrerEmail] || !Array.isArray(users.users[saved.referrerEmail].state?.positionPurchases) ||
                        saved.bonus.source !== 'referral_bonus' || saved.bonus.unitValue !== 5 ||
                        saved.bonus.quantity !== 1 || saved.bonus.status !== 'aprovado' ||
                        saved.bonus.referredUserId !== getReferredUserId(owner, ownerEmail) ||
                        saved.bonus.balanceCredited !== false || saved.bonus.id !== bonusId ||
                        typeof saved.bonus.date !== 'string' ||
                        !Number.isSafeInteger(saved.bonus.approvedAt) || saved.bonus.approvedAt <= found.approvedAt))) {
                    uncertainSupabaseMutation = true;
                    throw new Error('Resposta inválida do bônus de indicação.');
                  }
                  if (saved.referralHandled) found.referralFirstActivation = true;
                  if (saved.bonus) {
                    bonusOwner = users.users[saved.referrerEmail];
                    previousBonusPurchases = bonusOwner.state.positionPurchases;
                    bonusOwner.state.positionPurchases = [...previousBonusPurchases, saved.bonus];
                  }
                }
                try {
                  await saveUsers(users, usersFilePath);
                } catch (error) {
                  console.error('A aprovação foi salva no Supabase, mas não foi possível atualizar a cópia local de contas:', error);
                }
              } else {
                if (cashEntry) {
                  if (previousCashEntries !== undefined && !Array.isArray(previousCashEntries)) {
                    throw new Error('Lançamentos automáticos inválidos.');
                  }
                  const entries = previousCashEntries || [];
                  users.cashPurchaseEntries = entries.some((item) => item.purchase_id === purchaseId)
                    ? entries
                    : [...entries, cashEntry];
                }
                await writeUsers(users);
              }
            } catch (error) {
              owner.state.balance = previousBalance;
              owner.state.needsNextCycle = previousNeedsNextCycle;
              if (previousManualBlock === undefined) delete owner.state.manualCycleBlock;
              else owner.state.manualCycleBlock = previousManualBlock;
              if (previousCycleDeletions === undefined) delete owner.state.cycleDeletions;
              else owner.state.cycleDeletions = previousCycleDeletions;
              if (previousSingleCycleSlot === undefined) delete found.singleCycleSlot;
              else found.singleCycleSlot = previousSingleCycleSlot;
              if (previousConsolidatedQueue === undefined) delete found.consolidatedQueue;
              else found.consolidatedQueue = previousConsolidatedQueue;
              if (previousQueueOrigin === undefined) delete found.queueOrigin;
              else found.queueOrigin = previousQueueOrigin;
              if (previousCycleRestartQueue === undefined) delete found.cycleRestartQueue;
              else found.cycleRestartQueue = previousCycleRestartQueue;
              if (previousCycleRestartQuantity === undefined) delete found.cycleRestartQuantity;
              else found.cycleRestartQuantity = previousCycleRestartQuantity;
              found.status = previousStatus;
              if (previousApprovedAt === undefined) delete found.approvedAt;
              else found.approvedAt = previousApprovedAt;
              if (previousBalanceCredited === undefined) delete found.balanceCredited;
              else found.balanceCredited = previousBalanceCredited;
              if (previousFirstActivation === undefined) delete found.referralFirstActivation;
              else found.referralFirstActivation = previousFirstActivation;
              if (previousEverApproved === undefined) delete found.everApproved;
              else found.everApproved = previousEverApproved;
              if (bonusOwner) bonusOwner.state.positionPurchases = previousBonusPurchases;
              if (previousCashEntries === undefined) delete users.cashPurchaseEntries;
              else users.cashPurchaseEntries = previousCashEntries;
              if (!cashEntry) throw error;
              console.error('Falha ao registrar aprovação e entrada no caixa:', error);
              let detail = error.message;
              if (error.responseBody) {
                try {
                  const supabaseError = JSON.parse(error.responseBody);
                  detail += ` ${[supabaseError.code, supabaseError.message, supabaseError.details, supabaseError.hint].filter(Boolean).join(' | ')}`;
                } catch {
                  detail += ` ${error.responseBody}`;
                }
              }
              throw new HttpError(503, `Não foi possível aprovar a compra e registrar a entrada no caixa. Detalhes: ${detail}`, 'PURCHASE_CASH_STORAGE_FAILED');
            }
            if (bonusOwner) awardedReferralEmail = owner.referredBy;
            purchaseChanged = true;
          }
        });
        if (awardedReferralEmail) notifyAutomaticChange(awardedReferralEmail);
        if (purchaseChanged || (owner.state.manualCycleBlock && !owner.state.manualCycleBlock.active)) notifyAutomaticChange(ownerEmail);
        requestAutomaticProcessing(users);
        sendJson(response, 200, {
          id: purchaseId,
          status: found.status,
          userBalance: Number(owner.state.balance) || 0
        });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/operational-queue/defer') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        if (!body || typeof body.id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.id) ||
            !Number.isSafeInteger(body.revision) || body.revision < 0) {
          throw new HttpError(400, 'Identificação da fila inválida.', 'INVALID_OPERATIONAL_QUEUE_POSITION');
        }
        const result = await withStoreWrite(async () => {
          if (supabaseStore) {
            try {
              const saved = await supabaseStore.deferOperationalQueue(body.id, body.revision);
              if (!saved || saved.deferred !== true) throw new Error('Resposta inválida do adiamento.');
              return saved;
            } catch (error) {
              console.error('Falha ao adiar posição da fila operacional:', error);
              if (error.status === 400) {
                let detail;
                try { detail = JSON.parse(error.responseBody).message; } catch { detail = null; }
                if (typeof detail === 'string' && detail) {
                  throw new HttpError(409, detail, 'OPERATIONAL_QUEUE_CONFLICT');
                }
              }
              throw new HttpError(503, 'Não foi possível adiar a posição. Verifique a migração de adiamento e atualize a fila.', 'OPERATIONAL_QUEUE_UNAVAILABLE');
            }
          }
          const current = syncQueueMovements(users, buildQueues(users));
          const deferred = deferQueuePosition(current.state, current.entries, body.id, body.revision);
          if (deferred.error) throw new HttpError(409, deferred.error, 'OPERATIONAL_QUEUE_CONFLICT');
          await saveLocalOperationalQueue(users, current.state);
          return deferred;
        });
        notifyAutomaticChange();
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/operational-queue/move') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        if (!body || typeof body.id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.id) ||
            !Number.isSafeInteger(body.revision) || body.revision < 0 ||
            !['initial', 'retro'].includes(body.stage) ||
            !Number.isSafeInteger(body.amountCents) || body.amountCents < 1) {
          throw new HttpError(400, 'Identificação da fila inválida.', 'INVALID_OPERATIONAL_QUEUE_POSITION');
        }
        const recoveryKey = JSON.stringify([body.id, body.revision, body.stage, body.amountCents]);
        let creditedEmail = '';
        const result = await withStoreWrite(async () => {
          if (supabaseStore) {
            try {
              const saved = await supabaseStore.moveOperationalQueue(body.id, body.revision, body.stage, body.amountCents);
              if (!saved || typeof saved.duplicate !== 'boolean' || ![5, 10].includes(saved.unitValue) ||
                  !saved.state || !Array.isArray(saved.withdrawals) || !saved.withdrawal ||
                  saved.withdrawal.approvalRef !== `operational:${body.id}:${body.revision}` ||
                  saved.withdrawal.filaItemId !== body.id || saved.withdrawal.revision !== body.revision ||
                  saved.withdrawal.origin !== (body.stage === 'initial' ? 'fila_inicial' : 'retroalimentacao') ||
                  saved.withdrawal.amountCents !== body.amountCents || saved.withdrawal.status !== 'pago' ||
                  saved.withdrawals.filter((item) => item && item.approvalRef === saved.withdrawal.approvalRef &&
                    item.id === saved.withdrawal.id && item.amountCents === body.amountCents && item.status === 'pago').length !== 1) {
                uncertainSupabaseMutation = true;
                uncertainQueueMove = recoveryKey;
                throw new Error('Resposta inválida da movimentação.');
              }
              if (saved.state !== undefined) {
                uncertainSupabaseMutation = true;
                uncertainQueueMove = recoveryKey;
                const owner = users.users[saved.ownerEmail];
                if (!owner || !saved.state ||
                    typeof saved.state !== 'object' || Array.isArray(saved.state) ||
                    (typeof owner.accountGeneration === 'string' ? owner.accountGeneration.trim() : '') !== saved.accountGeneration ||
                    typeof saved.state.operationalCreditVersion !== 'string' ||
                    !saved.state.operationalCreditVersion) {
                  throw new Error('Estado retornado pela aprovação é inválido.');
                }
                balanceInCents(saved.state.balance);
                owner.state = saved.state;
                owner.withdrawals = saved.withdrawals;
                creditedEmail = saved.ownerEmail;
                await saveUsers(users, usersFilePath);
              }
              if (uncertainQueueMove === recoveryKey) {
                uncertainSupabaseMutation = false;
                uncertainQueueMove = null;
              }
              return { duplicate: saved.duplicate };
            } catch (error) {
              if (!error.status || error.status >= 500) {
                uncertainSupabaseMutation = true;
                uncertainQueueMove = recoveryKey;
              }
              console.error('Falha ao movimentar a fila operacional:', error);
              if (error.status === 400) {
                let detail;
                try { detail = JSON.parse(error.responseBody).message; } catch { detail = null; }
                if (typeof detail === 'string' && detail) {
                  throw new HttpError(409, detail, 'OPERATIONAL_QUEUE_CONFLICT');
                }
              }
              throw new HttpError(503, 'Não foi possível confirmar a aprovação. Confira a migração de repasses e tente novamente a mesma posição.', 'OPERATIONAL_QUEUE_UNAVAILABLE');
            }
          }
          const current = syncQueueMovements(users, buildQueues(users));
          const moved = moveQueuePosition(current.state, current.entries, body.id, body.revision, body.stage);
          if (moved.error) throw new HttpError(409, moved.error, 'OPERATIONAL_QUEUE_CONFLICT');
          if (moved.duplicate) {
            const existing = current.entries.find((item) => item.id === body.id);
            const owner = existing && users.users[existing.email];
            const ref = `operational:${body.id}:${body.revision}`;
            const withdrawal = owner && Array.isArray(owner.withdrawals) &&
              owner.withdrawals.find((item) => item && item.approvalRef === ref);
            if (!withdrawal || withdrawal.amountCents !== body.amountCents || withdrawal.status !== 'pago') {
              throw new HttpError(409, 'Aprovação anterior exige conciliação.', 'OPERATIONAL_WITHDRAWAL_CONFLICT');
            }
            if (current.changed) await saveLocalOperationalQueue(users, current.state);
            return moved;
          }
          const entry = current.entries.find((item) => item.id === body.id);
          const owner = entry && users.users[entry.email];
          if (!owner || !owner.state) throw new Error('Proprietário da posição operacional não encontrado.');
          const ref = `operational:${body.id}:${body.revision}`;
          const previousCash = users.cashPurchaseEntries;
          if (previousCash !== undefined && !Array.isArray(previousCash)) {
            throw new Error('Lançamentos automáticos inválidos.');
          }
          const previousManualCash = users.cashHistoryInUsers ? [] : await loadCashEntries(cashFilePath);
          if ([...previousManualCash, ...(previousCash || [])].some((item) => item.approval_ref === ref)) {
            throw new HttpError(409, 'Lançamento da aprovação já existe; revise a fila.', 'OPERATIONAL_CASH_CONFLICT');
          }
          const quantity = getOperationalCashQuantity(owner.state, entry);
          const amount = getOperationalAmountCents(owner.state, entry);
          if (amount !== body.amountCents) {
            throw new HttpError(409, 'Valor contabilizado alterado; atualize a fila antes de aprovar.', 'OPERATIONAL_AMOUNT_CHANGED');
          }
          const credit = entry.unitValue === 5;
          if (credit && body.stage === 'initial' && entry.revision === 0 && entry.entryType === 'purchase' && entry.cycleApproved) {
            throw new HttpError(409, 'Esta posição já possui crédito anterior e exige revisão.', 'OPERATIONAL_CREDIT_REVIEW_REQUIRED');
          }
          if (credit && (quantity < 1 || quantity > 3)) {
            throw new HttpError(409, 'Quantidade inicial exige revisão.', 'OPERATIONAL_CREDIT_REVIEW_REQUIRED');
          }
          balanceInCents(owner.state.balance);
          if (owner.withdrawals !== undefined && !Array.isArray(owner.withdrawals)) {
            throw new Error('Histórico de saques inválido.');
          }
          const previousWithdrawals = owner.withdrawals;
          if ((previousWithdrawals || []).some((withdrawal) => withdrawal && withdrawal.approvalRef === ref)) {
            throw new HttpError(409, 'Lançamento da aprovação já existe; revise a fila.', 'OPERATIONAL_WITHDRAWAL_CONFLICT');
          }
          const cash = await localCashBalances(users);
          const ten = getLocalTenCash(users);
          const available = entry.unitValue === 10 && ten.tenSeparated
            ? (cash.total - cash.reserved < cash.tenReserve ? cash.total - cash.reserved : cash.tenReserve)
            : cash.available;
          if (available < BigInt(amount)) {
            throw new HttpError(409, 'Caixa disponível insuficiente para esta aprovação.', 'OPERATIONAL_CASH_INSUFFICIENT');
          }
          const cashEntry = tagLocalTenCash(users, createCycleCashEntry(owner, entry.email,
            body.stage === 'initial' ? 'Fila operacional — Etapa 1' : 'Fila operacional — Retroalimentação', amount),
          entry.unitValue);
          cashEntry.approval_ref = ref;
          users.cashPurchaseEntries = [...(previousCash || []), cashEntry];
          const createdAt = cashEntry.occurred_at;
          owner.withdrawals = [...(previousWithdrawals || []), {
            id: `operational-${body.id}-${body.revision}`, approvalRef: ref,
            filaItemId: body.id, revision: body.revision,
            origin: body.stage === 'initial' ? 'fila_inicial' : 'retroalimentacao',
            amount: amount / 100, amountCents: amount, fee: 0, netAmount: amount / 100,
            pixKey: owner.pixKey || null, status: 'pago', simulated: false, createdAt, processedAt: createdAt
          }];
          if (credit && body.stage === 'retro') {
            current.state.entries.find((item) => item.id === entry.id).retroCreditRevision = body.revision;
          }
          try {
            await saveLocalOperationalQueue(users, current.state);
          } catch (error) {
            if (previousWithdrawals === undefined) delete owner.withdrawals;
            else owner.withdrawals = previousWithdrawals;
            if (previousCash === undefined) delete users.cashPurchaseEntries;
            else users.cashPurchaseEntries = previousCash;
            throw error;
          }
          creditedEmail = entry.email;
          return moved;
        }, recoveryKey);
        if (!result.duplicate || creditedEmail) notifyAutomaticChange(creditedEmail);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cycle-positions/approve') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = normalizeEmailAddress(body.email);
        if (!ownerEmail || typeof body.purchaseId !== 'string' || !body.purchaseId ||
            !Number.isSafeInteger(body.positionIndex) || body.positionIndex < 0 ||
            !Number.isSafeInteger(body.approvedAt) || body.approvedAt < 0) {
          throw new HttpError(400, 'Identificação da posição inválida.', 'INVALID_CYCLE_POSITION');
        }
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const state = owner && owner.state;
          const purchases = state && state.positionPurchases;
          const purchase = Array.isArray(purchases) && purchases.find((item) => item.id === body.purchaseId);
          if (!purchase || purchase.status !== 'aprovado' ||
              (Number(purchase.approvedAt) || 0) !== body.approvedAt) {
            throw new HttpError(409, 'A posição da fila foi alterada. Atualize o painel.', 'CYCLE_POSITION_CHANGED');
          }
          if (![5, 10].includes(purchase.unitValue) || !Number.isSafeInteger(purchase.quantity) ||
              body.positionIndex >= purchaseQueueSlots(purchase)) {
            throw new HttpError(400, 'Posição ou valor da compra inválido.', 'INVALID_CYCLE_POSITION');
          }
          if (purchase.unitValue === 10) {
            throw new HttpError(409, 'Aprove a recompra na Etapa 2 para creditar esta posição.', 'CYCLE_TEN_USE_REPURCHASE');
          }
          return approveManualFive(users, ownerEmail, body, false);
        });
        if (!result.duplicate) notifyAutomaticChange(ownerEmail);
        requestAutomaticProcessing(users);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cycle-repurchases/approve') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = normalizeEmailAddress(body.email);
        if (!ownerEmail || !['purchase', 'reentry'].includes(body.sourceType) ||
            typeof body.sourceId !== 'string' || !body.sourceId ||
            !Number.isSafeInteger(body.positionIndex) || body.positionIndex < 0 ||
            !Number.isSafeInteger(body.approvedAt) || body.approvedAt < 0) {
          throw new HttpError(400, 'Identificação da posição inválida.', 'INVALID_CYCLE_POSITION');
        }
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const state = owner && owner.state;
          if (!state) throw new HttpError(404, 'Usuário não encontrado.', 'CYCLE_USER_NOT_FOUND');
          const reentries = getCycleReentries(state);
          const source = body.sourceType === 'purchase'
            ? (Array.isArray(state.positionPurchases) && state.positionPurchases.find((item) => item.id === body.sourceId))
            : reentries.find((item) => item.id === body.sourceId);
          const quantity = body.sourceType === 'purchase' ? source && source.quantity
            : source && (source.quantity === undefined ? 1 : source.quantity);
          const queueSlots = body.sourceType === 'purchase' && source ? purchaseQueueSlots(source) : 1;
          if (!source || (body.sourceType === 'purchase' && source.status !== 'aprovado') ||
              (Number(source.approvedAt) || 0) !== body.approvedAt ||
              ![5, 10].includes(source.unitValue) || !Number.isSafeInteger(quantity) || quantity < 1 ||
              body.positionIndex >= queueSlots) {
            throw new HttpError(409, 'A posição da fila foi alterada. Atualize o painel.', 'CYCLE_POSITION_CHANGED');
          }
          requireExistingCyclePosition(state, body.sourceType, body.sourceId, body.positionIndex, body.approvedAt);
          if (source.unitValue === 5) {
            throw new HttpError(409, 'Use as aprovações manuais da fila inicial e da retroalimentação.', 'MANUAL_QUEUE_REQUIRED');
          }
          const existing = reentries.find((item) => item.sourceType === body.sourceType &&
            item.sourceId === body.sourceId && item.sourcePositionIndex === body.positionIndex);
          if (existing) return { entry: existing, duplicate: true };
          if (body.sourceType !== 'purchase') {
            throw new HttpError(409, 'Aprove esta vaga na Etapa 3.', 'CYCLE_TEN_USE_STAGE3');
          }
          const updated = await processManualTenStep(users, {
            email: ownerEmail, entryType: 'purchase', id: body.sourceId,
            index: body.positionIndex, approvedAt: body.approvedAt
          });
          const tenEntry = getCycleReentries(updated).find((item) => item.sourceType === body.sourceType &&
            item.sourceId === body.sourceId && item.sourcePositionIndex === body.positionIndex);
          if (!tenEntry) throw new Error('Recompra automática não encontrada após aprovação.');
          return { entry: tenEntry, duplicate: false };
        });
        if (result.entry && result.entry.unitValue === 10 && !result.duplicate) {
          notifyAutomaticChange(ownerEmail);
        }
        requestAutomaticProcessing(users);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cycle-reentries/approve') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = normalizeEmailAddress(body.email);
        if (!ownerEmail || typeof body.entryId !== 'string' || !body.entryId ||
            !Number.isSafeInteger(body.approvedAt) || body.approvedAt < 1) {
          throw new HttpError(400, 'Identificação da posição inválida.', 'INVALID_CYCLE_POSITION');
        }
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const state = owner && owner.state;
          if (!state) throw new HttpError(404, 'Usuário não encontrado.', 'CYCLE_USER_NOT_FOUND');
          const reentries = getCycleReentries(state);
          const entry = reentries.find((item) => item.id === body.entryId);
          if (!entry || entry.approvedAt !== body.approvedAt) {
            throw new HttpError(409, 'A posição da fila foi alterada. Atualize o painel.', 'CYCLE_POSITION_CHANGED');
          }
          if (entry.unitValue === 10) {
            throw new HttpError(409, 'Aprove esta vaga na Etapa 3.', 'CYCLE_TEN_USE_STAGE3');
          }
          throw new HttpError(409, 'Use a aprovação manual da retroalimentação.', 'MANUAL_QUEUE_REQUIRED');
        });
        requestAutomaticProcessing(users);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cycle-stage3/approve') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = normalizeEmailAddress(body.email);
        if (!ownerEmail || typeof body.entryId !== 'string' || !body.entryId ||
            !Number.isSafeInteger(body.approvedAt) || body.approvedAt < 1) {
          throw new HttpError(400, 'Identificação da posição inválida.', 'INVALID_CYCLE_POSITION');
        }
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const state = owner && owner.state;
          if (!state) throw new HttpError(404, 'Usuário não encontrado.', 'CYCLE_USER_NOT_FOUND');
          const reentries = getCycleReentries(state);
          const entry = reentries.find((item) => item.id === body.entryId);
          if (!entry || entry.approvedAt !== body.approvedAt) {
            throw new HttpError(409, 'A posição da fila foi alterada. Atualize o painel.', 'CYCLE_POSITION_CHANGED');
          }
          requireExistingCyclePosition(state, 'reentry', entry.id, 0, entry.approvedAt);
          if (entry.unitValue === 10) {
            if (entry.stage3Approved) return { balance: state.balance, duplicate: true };
            const updated = await processManualTenStep(users, {
              email: ownerEmail, entryType: 'reentry', id: entry.id, index: 0, approvedAt: entry.approvedAt
            });
            return { balance: updated.balance, duplicate: false, cycleUnitValue: 10 };
          }
          return approveManualFive(users, ownerEmail, body, true);
        });
        if (!result.duplicate) notifyAutomaticChange(ownerEmail);
        for (const client of queueEventClients) {
          if (!readSession(client.request, authenticatedSessions)) {
            client.response.end();
            continue;
          }
          client.response.write('data: fila-atualizada\n\n');
        }
        requestAutomaticProcessing(users);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/queues/events') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na sua conta para continuar.', 'AUTHENTICATION_REQUIRED');
        }
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no'
        });
        const client = { request, response };
        queueEventClients.add(client);
        response.on('close', () => queueEventClients.delete(client));
        response.on('error', (error) => {
          queueEventClients.delete(client);
          console.error('Falha ao atualizar a fila em tempo real:', error);
        });
        response.write(': conectado\n\n');
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cycle-block') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'Identificação do bloqueio inválida.', 'INVALID_CYCLE_BLOCK');
        }
        const ownerEmail = normalizeEmailAddress(body.email);
        if (!ownerEmail || typeof body.active !== 'boolean') {
          throw new HttpError(400, 'Identificação do bloqueio inválida.', 'INVALID_CYCLE_BLOCK');
        }
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          if (!owner || !owner.state) throw new HttpError(404, 'Usuário não encontrado.', 'CYCLE_USER_NOT_FOUND');
          if (isAuthorizedAdministrator(owner, ownerEmail)) {
            throw new HttpError(403, 'A conta de ADM não pode ser bloqueada.', 'ADMIN_BLOCK_FORBIDDEN');
          }
          getDepositLock(owner.state);
          const previous = owner.state.manualCycleBlock;
          let block;
          if (body.active) {
            if (!['purchase', 'reentry'].includes(body.sourceType) ||
                typeof body.sourceId !== 'string' || !body.sourceId ||
                !Number.isSafeInteger(body.positionIndex) || body.positionIndex < 0 ||
                !Number.isSafeInteger(body.approvedAt) || body.approvedAt < 0) {
              throw new HttpError(400, 'Identificação da posição inválida.', 'INVALID_CYCLE_POSITION');
            }
            if (previous && previous.active) {
              if (previous.sourceType === body.sourceType && previous.sourceId === body.sourceId &&
                  previous.positionIndex === body.positionIndex && previous.approvedAt === body.approvedAt) {
                return previous;
              }
              throw new HttpError(409, 'O usuário já está bloqueado por outra posição.', 'CYCLE_BLOCK_ACTIVE');
            }
            const cycleQueueList = { 5: [], 10: [] };
            buildQueues(users, cycleQueueList);
            const source = [5, 10].flatMap((amount) => cycleQueueList[amount].map((item) => ({ ...item, unitValue: amount })))
              .find((item) => item.email === ownerEmail && item.entryType === body.sourceType &&
                item.purchaseId === body.sourceId && item.purchasePositionIndex === body.positionIndex &&
                item.approvedAt === body.approvedAt && !item.deleted);
            if (!source) throw new HttpError(409, 'A posição da fila foi alterada. Atualize o painel.', 'CYCLE_POSITION_CHANGED');
            if (source.unitValue === 10) {
              const linked = getCycleReentries(owner.state).find((entry) => entry.sourceType === source.entryType &&
                entry.sourceId === source.purchaseId && entry.sourcePositionIndex === source.purchasePositionIndex);
              if ((source.entryType === 'reentry' && !source.stage3Approved) ||
                  (source.entryType === 'purchase' && (!linked || !linked.stage3Approved))) {
                throw new HttpError(409, 'Aprove a Etapa 3 antes de bloquear esta posição.', 'CYCLE_STAGE3_PENDING');
              }
            }
            const amount = source.unitValue * source.purchasedPositions;
            if (!Number.isSafeInteger(amount) || amount < 1 || amount > 9999999) {
              throw new HttpError(400, 'Valor da posição indisponível para pagamento.', 'INVALID_PAYMENT_PLAN');
            }
            if (!hasPaymentForPosition(users.paymentPlans, source.unitValue, source.purchasedPositions)) {
              throw new HttpError(409, `Configure o checkout de R$ ${amount} antes de bloquear.`, 'CYCLE_BLOCK_PIX_NOT_CONFIGURED');
            }
            block = { active: true, id: randomUUID(), sourceType: body.sourceType, sourceId: body.sourceId,
              positionIndex: body.positionIndex, approvedAt: body.approvedAt, unitValue: source.unitValue,
              quantity: source.purchasedPositions, amount };
          } else {
            if (typeof body.blockId !== 'string' || !body.blockId) {
              throw new HttpError(400, 'Identificação do bloqueio inválida.', 'INVALID_CYCLE_BLOCK');
            }
            if (!previous || previous.id !== body.blockId) {
              throw new HttpError(409, 'O bloqueio foi alterado. Atualize o painel.', 'CYCLE_BLOCK_CHANGED');
            }
            if (!previous.active) return previous;
            block = { ...previous, active: false };
          }
          if (supabaseStore) {
            let saved;
            try {
              saved = await supabaseStore.setManualCycleBlock(ownerEmail, block);
            } catch (error) {
              console.error('Falha ao atualizar bloqueio no Supabase:', error);
              throw new HttpError(503, 'Não foi possível atualizar o bloqueio. Verifique o armazenamento e tente novamente.', 'CYCLE_BLOCK_STORAGE_FAILED');
            }
            if (!saved || !saved.block || saved.block.active !== block.active ||
                (block.active ? saved.block.sourceType !== block.sourceType || saved.block.sourceId !== block.sourceId ||
                  saved.block.positionIndex !== block.positionIndex || saved.block.approvedAt !== block.approvedAt ||
                  saved.block.unitValue !== block.unitValue || saved.block.quantity !== block.quantity ||
                  saved.block.amount !== block.amount : saved.block.id !== block.id)) {
              throw new Error('Resposta inválida do armazenamento de bloqueio.');
            }
            getDepositLock({ manualCycleBlock: saved.block });
            owner.state.manualCycleBlock = saved.block;
            try {
              await saveUsers(users, usersFilePath);
            } catch (error) {
              console.error('O bloqueio foi salvo no Supabase, mas a cópia local não pôde ser atualizada:', error);
            }
            return saved.block;
          }
          owner.state.manualCycleBlock = block;
          try {
            await writeUsers(users);
          } catch (error) {
            if (previous === undefined) delete owner.state.manualCycleBlock;
            else owner.state.manualCycleBlock = previous;
            console.error('Falha ao atualizar bloqueio no armazenamento local:', error);
            throw new HttpError(503, 'Não foi possível atualizar o bloqueio. Tente novamente.', 'CYCLE_BLOCK_STORAGE_FAILED');
          }
          return block;
        });
        for (const client of accountEventClients) {
          const clientEmail = readSession(client.request, authenticatedSessions);
          if (!clientEmail) {
            client.response.end();
          } else if (clientEmail === ownerEmail) {
            client.response.write('data: bloqueio-atualizado\n\n');
          }
        }
        for (const client of queueEventClients) {
          if (!readSession(client.request, authenticatedSessions)) {
            client.response.end();
            continue;
          }
          client.response.write('data: fila-atualizada\n\n');
        }
        requestAutomaticProcessing(users);
        sendJson(response, 200, { block: result, depositLock: getDepositLock(users.users[ownerEmail].state) });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/cycle-positions/delete') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = normalizeEmailAddress(body && body.email);
        if (!ownerEmail || !body || !['purchase', 'reentry'].includes(body.sourceType) ||
            typeof body.sourceId !== 'string' || !body.sourceId ||
            !Number.isSafeInteger(body.positionIndex) || body.positionIndex < 0 ||
            (body.sourceType === 'reentry' && body.positionIndex !== 0) ||
            !Number.isSafeInteger(body.approvedAt) || body.approvedAt < 0) {
          throw new HttpError(400, 'Identificação da posição inválida.', 'INVALID_CYCLE_POSITION');
        }
        const position = { sourceType: body.sourceType, sourceId: body.sourceId,
          positionIndex: body.positionIndex, approvedAt: body.approvedAt };
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const state = owner && owner.state;
          if (!state) throw new HttpError(404, 'Usuário não encontrado.', 'CYCLE_USER_NOT_FOUND');
          const deletions = getCycleDeletions(state);
          if (isCycleDeleted(state, position.sourceType, position.sourceId, position.positionIndex, position.approvedAt)) {
            return { duplicate: true };
          }
          const cycleQueueList = { 5: [], 10: [] };
          buildQueues(users, cycleQueueList);
          const ownerEntries = [5, 10].flatMap((amount) => cycleQueueList[amount])
            .filter((entry) => entry.email === ownerEmail && !entry.deleted);
          const source = ownerEntries.find((entry) => entry.entryType === position.sourceType &&
            entry.purchaseId === position.sourceId && entry.purchasePositionIndex === position.positionIndex &&
            entry.approvedAt === position.approvedAt);
          if (!source) throw new HttpError(409, 'A posição da fila foi alterada. Atualize o painel.', 'CYCLE_POSITION_CHANGED');
          if (source.entryType === 'reentry' && source.manualRetro && !source.stage3Approved) {
            throw new HttpError(409, 'Conclua ou revise a retroalimentação antes de excluir a posição.', 'MANUAL_QUEUE_RESERVE_PROTECTED');
          }
          if (supabaseStore) {
            let saved;
            try {
              saved = await supabaseStore.deleteCyclePosition(ownerEmail, position);
            } catch (error) {
              console.error('Falha ao excluir posição do ciclo no Supabase:', error);
              throw new HttpError(503, 'Não foi possível excluir a posição. Verifique o armazenamento e tente novamente.', 'CYCLE_DELETE_STORAGE_FAILED');
            }
            if (!saved || typeof saved.duplicate !== 'boolean') throw new Error('Resposta inválida da exclusão do ciclo.');
            const persisted = getCycleDeletions({ cycleDeletions: saved.deletions });
            if (!isCycleDeleted({ cycleDeletions: persisted }, position.sourceType, position.sourceId, position.positionIndex, position.approvedAt)) {
              throw new Error('A exclusão da posição não foi confirmada pelo armazenamento.');
            }
            state.cycleDeletions = persisted;
            try {
              await saveUsers(users, usersFilePath);
            } catch (error) {
              console.error('A exclusão foi salva no Supabase, mas a cópia local não pôde ser atualizada:', error);
            }
            return { duplicate: saved.duplicate };
          }
          const previous = state.cycleDeletions;
          state.cycleDeletions = [...deletions, position];
          try {
            await writeUsers(users);
          } catch (error) {
            if (previous === undefined) delete state.cycleDeletions;
            else state.cycleDeletions = previous;
            console.error('Falha ao excluir posição do ciclo no armazenamento local:', error);
            throw new HttpError(503, 'Não foi possível excluir a posição. Tente novamente.', 'CYCLE_DELETE_STORAGE_FAILED');
          }
          return { duplicate: false };
        });
        for (const client of queueEventClients) {
          if (!readSession(client.request, authenticatedSessions)) client.response.end();
          else client.response.write('data: fila-atualizada\n\n');
        }
        requestAutomaticProcessing(users);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/account/events') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na sua conta para continuar.', 'AUTHENTICATION_REQUIRED');
        }
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no'
        });
        const client = { request, response };
        accountEventClients.add(client);
        response.on('close', () => accountEventClients.delete(client));
        response.on('error', (error) => {
          accountEventClients.delete(client);
          console.error('Falha ao atualizar bloqueio em tempo real:', error);
        });
        response.write(': conectado\n\n');
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/users/reset-password') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const targetEmail = body && typeof body.email === 'string' ? normalizeEmailAddress(body.email) : '';
        const newPassword = body && typeof body.password === 'string' ? body.password : '';
        if (!targetEmail) throw new HttpError(400, 'Informe a conta do usuário.', 'INVALID_USER');
        if (newPassword.length < 8 || newPassword.length > 128) {
          throw new HttpError(400, 'A nova senha deve ter entre 8 e 128 caracteres.', 'INVALID_PASSWORD');
        }
        const saltForPassword = randomBytes(16);
        const derivedPassword = await scryptAsync(newPassword, saltForPassword, 64);
        await withStoreWrite(async () => {
          const target = users.users[targetEmail];
          if (!target) throw new HttpError(404, 'Usuário não encontrado.', 'USER_NOT_FOUND');
          if (target.role === 'admin' || isAuthorizedAdministrator(target, targetEmail)) {
            throw new HttpError(403, 'A senha de contas de ADM não pode ser redefinida por aqui.', 'ADMIN_PASSWORD_RESET_FORBIDDEN');
          }
          const previousHash = target.passwordHash;
          const previousReset = target.passwordReset;
          target.passwordHash = `${saltForPassword.toString('hex')}:${derivedPassword.toString('hex')}`;
          delete target.passwordReset;
          try {
            await writeUsers(users);
          } catch (error) {
            target.passwordHash = previousHash;
            if (previousReset !== undefined) target.passwordReset = previousReset;
            console.error('Falha ao salvar a nova senha do usuário:', error);
            throw new HttpError(503, 'Não foi possível salvar a nova senha. Verifique o armazenamento e tente novamente.', 'PASSWORD_STORAGE_FAILED');
          }
        });
        for (const [sessionId, sessionEmail] of authenticatedSessions) {
          if (sessionEmail === targetEmail) authenticatedSessions.delete(sessionId);
        }
        sendJson(response, 200, { passwordUpdated: true, email: targetEmail });
        return;
      }

      if (request.method === 'POST' && ['/api/admin/users/pix-key', '/api/admin/users/delete'].includes(url.pathname)) {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const targetEmail = body && typeof body.email === 'string' ? normalizeEmailAddress(body.email) : '';
        if (!targetEmail) throw new HttpError(400, 'Informe a conta do usuário.', 'INVALID_USER');

        if (url.pathname === '/api/admin/users/pix-key') {
          const pixKeyType = typeof body.pixKeyType === 'string' ? body.pixKeyType : '';
          const pixKey = typeof body.pixKey === 'string' ? body.pixKey.trim() : '';
          if (!pixKey) throw new HttpError(400, 'Chave Pix não adicionada', 'PIX_KEY_REQUIRED');
          if (!isValidPixKey(pixKeyType, pixKey)) {
            throw new HttpError(400, 'Confira o tipo e o formato da chave Pix informada.', 'INVALID_PIX_KEY');
          }
          const updatedPixKey = { type: pixKeyType, value: normalizePixKey(pixKeyType, pixKey) };
          const result = await withStoreWrite(async () => {
            const target = users.users[targetEmail];
            if (!target) throw new HttpError(404, 'Usuário não encontrado.', 'USER_NOT_FOUND');
            const previousPixKey = target.pixKey;
            target.pixKey = updatedPixKey;
            try {
              await writeUsers(users);
            } catch (error) {
              if (previousPixKey === undefined) delete target.pixKey;
              else target.pixKey = previousPixKey;
              console.error('Falha ao salvar a chave Pix do usuário:', error);
              throw new HttpError(503, 'Não foi possível salvar a chave Pix. Verifique o armazenamento e tente novamente.', 'PIX_KEY_STORAGE_FAILED');
            }
            return { email: targetEmail, pixKey: updatedPixKey };
          });
          sendJson(response, 200, result);
          return;
        }

        await withStoreWrite(async () => {
          const current = await loadCurrentUsers(users);
          if (!isAuthorizedAdministrator(current.users[email], email)) {
            throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
          }
          const target = current.users[targetEmail];
          if (!target && pendingLocalUserDeletions.has(targetEmail)) {
            try {
              await saveUsers(users, usersFilePath);
              pendingLocalUserDeletions.delete(targetEmail);
            } catch (error) {
              console.error('Falha ao sincronizar a exclusão na cópia local:', error);
              throw new HttpError(503, 'A conta foi excluída no Supabase, mas a cópia local não pôde ser atualizada. Corrija o armazenamento e tente novamente.', 'USER_DELETE_LOCAL_SYNC_FAILED');
            }
            return;
          }
          if (!target) throw new HttpError(404, 'Usuário não encontrado.', 'USER_NOT_FOUND');
          if (targetEmail === email || target.role === 'admin' || isAuthorizedAdministrator(target, targetEmail)) {
            throw new HttpError(403, 'Contas de ADM não podem ser excluídas.', 'ADMIN_DELETE_FORBIDDEN');
          }
          if (getCycleReentries(target.state || {}).some((entry) => entry.manualRetro && !entry.stage3Approved)) {
            throw new HttpError(409, 'Conclua ou revise a retroalimentação pendente antes de excluir a conta.', 'MANUAL_QUEUE_RESERVE_PROTECTED');
          }
          const remainingUsers = withoutDeletedUser(users.users, targetEmail);
          if (supabaseStore) {
            try {
              await supabaseStore.deleteUser(targetEmail, target.accountGeneration);
            } catch (error) {
              markUncertainSupabaseMutation(error);
              console.error('Falha ao excluir a conta no Supabase:', error);
              const detail = uncertainSupabaseMutation
                ? 'O resultado da exclusão é incerto. Reinicie o servidor para sincronizar as contas.'
                : error.code === 'USER_DELETE_NOT_CONFIRMED'
                  ? 'O Supabase não confirmou a exclusão. Sincronize as contas e tente novamente.'
                  : 'Não foi possível excluir a conta. Verifique o armazenamento e execute supabase-exclusao-conta.sql.';
              throw new HttpError(503, detail, 'USER_DELETE_STORAGE_FAILED');
            }
            users.users = remainingUsers;
            clearDeletedAccountSessions(targetEmail);
            try {
              await saveUsers(users, usersFilePath);
              pendingLocalUserDeletions.delete(targetEmail);
            } catch (error) {
              pendingLocalUserDeletions.add(targetEmail);
              console.error('A conta foi excluída no Supabase, mas a cópia local não pôde ser atualizada:', error);
              throw new HttpError(503, 'A conta foi excluída no Supabase, mas a cópia local não pôde ser atualizada. Corrija o armazenamento e tente novamente.', 'USER_DELETE_LOCAL_SYNC_FAILED');
            }
            return;
          }
          try {
            await saveUsers({ ...users, users: remainingUsers }, usersFilePath);
          } catch (error) {
            console.error('Falha ao excluir a conta no armazenamento local:', error);
            throw new HttpError(503, 'Não foi possível excluir a conta. Tente novamente.', 'USER_DELETE_STORAGE_FAILED');
          }
          users.users = remainingUsers;
          clearDeletedAccountSessions(targetEmail);
        });
        for (const clients of [queueEventClients, accountEventClients]) {
          for (const client of clients) {
            if (!readSession(client.request, authenticatedSessions)) client.response.end();
            else client.response.write(clients === queueEventClients ? 'data: fila-atualizada\n\n' : 'data: bloqueio-atualizado\n\n');
          }
        }
        sendJson(response, 200, { deleted: true });
        return;
      }

      if (['GET', 'POST'].includes(request.method) && url.pathname === '/api/admin/withdrawal-lock') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        if (request.method === 'GET') {
          sendJson(response, 200, { blocked: await withStoreWrite(() => getGlobalWithdrawalLock(users)) });
          return;
        }
        const body = await readBody(request);
        if (!body || typeof body.blocked !== 'boolean') {
          throw new HttpError(400, 'Informe se os saques devem ser bloqueados.', 'INVALID_WITHDRAWAL_LOCK');
        }
        await withStoreWrite(async () => {
          const previous = users.withdrawalLock;
          try {
            if (supabaseStore) await supabaseStore.saveWithdrawalLock(body.blocked);
            else {
              users.withdrawalLock = body.blocked;
              await saveUsers(users, usersFilePath);
            }
          } catch (error) {
            if (previous === undefined) delete users.withdrawalLock;
            else users.withdrawalLock = previous;
            console.error('Falha ao salvar o bloqueio geral de saques:', error);
            throw new HttpError(503, 'Não foi possível salvar o bloqueio de saques.', 'WITHDRAWAL_LOCK_STORAGE_FAILED');
          }
        });
        for (const client of accountEventClients) {
          if (readSession(client.request, authenticatedSessions)) client.response.write('data: bloqueio-atualizado\n\n');
        }
        sendJson(response, 200, { blocked: body.blocked });
        return;
      }

      if (request.method === 'DELETE' && url.pathname === '/api/admin/withdrawals') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = body && normalizeEmailAddress(body.email);
        if (!ownerEmail || typeof body.id !== 'string' || !body.id) {
          throw new HttpError(400, 'Solicitação de saque inválida.', 'INVALID_WITHDRAWAL_DELETION');
        }
        const notFound = () => new HttpError(404, 'Solicitação de saque não encontrada.', 'WITHDRAWAL_NOT_FOUND');
        const notFinished = () => new HttpError(409,
          'Somente saques aprovados ou rejeitados podem ser excluídos.', 'WITHDRAWAL_NOT_DELETABLE');
        await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          if (owner && owner.withdrawals !== undefined && !Array.isArray(owner.withdrawals)) {
            throw new Error('Histórico de saques inválido.');
          }
          if (supabaseStore) {
            let saved;
            try {
              saved = await supabaseStore.deleteWithdrawal(ownerEmail, body.id);
            } catch (error) {
              console.error('Falha ao excluir saque no Supabase:', error);
              throw new HttpError(503, 'Não foi possível excluir o saque. Confira se supabase-excluir-saque.sql foi aplicado e tente novamente.', 'WITHDRAWAL_DELETE_STORAGE_FAILED');
            }
            if (saved && saved.error === 'WITHDRAWAL_NOT_FOUND') throw notFound();
            if (saved && saved.error === 'WITHDRAWAL_NOT_DELETABLE') throw notFinished();
            if (!saved || !Array.isArray(saved.withdrawals) ||
                saved.withdrawals.some((item) => item && item.id === body.id)) {
              throw new Error('Resposta inválida do armazenamento de saques.');
            }
            if (owner) {
              owner.withdrawals = saved.withdrawals;
              try {
                await saveUsers(users, usersFilePath);
              } catch (error) {
                console.error('O saque foi excluído no Supabase, mas a cópia local não pôde ser atualizada:', error);
              }
            }
            return;
          }
          const previousWithdrawals = owner && owner.withdrawals;
          const current = (previousWithdrawals || []).find((item) => item && item.id === body.id);
          if (!current) throw notFound();
          if (!['aprovado', 'rejeitado'].includes(current.status)) throw notFinished();
          owner.withdrawals = previousWithdrawals.filter((item) => item !== current);
          try {
            await writeUsers(users);
          } catch (error) {
            owner.withdrawals = previousWithdrawals;
            console.error('Falha ao excluir saque no armazenamento local:', error);
            throw new HttpError(503, 'Não foi possível excluir o saque. Tente novamente.', 'WITHDRAWAL_DELETE_STORAGE_FAILED');
          }
        });
        sendJson(response, 200, { deleted: true });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/withdrawals/decision') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        const ownerEmail = body && normalizeEmailAddress(body.email);
        if (!ownerEmail || typeof body.id !== 'string' || !body.id || !['approve', 'reject'].includes(body.decision)) {
          throw new HttpError(400, 'Solicitação de saque inválida.', 'INVALID_WITHDRAWAL_DECISION');
        }
        const approving = body.decision === 'approve';
        const targetStatus = approving ? 'aprovado' : 'rejeitado';
        const result = await withStoreWrite(async () => {
          const owner = users.users[ownerEmail];
          const state = owner && owner.state;
          if (!state || typeof state !== 'object') {
            throw new HttpError(404, 'Conta da solicitação não encontrada.', 'WITHDRAWAL_OWNER_NOT_FOUND');
          }
          if (owner.withdrawals !== undefined && !Array.isArray(owner.withdrawals)) {
            throw new Error('Histórico de saques inválido.');
          }
          const withdrawals = owner.withdrawals || [];
          const index = withdrawals.findIndex((item) => item && item.id === body.id);
          if (index < 0) throw new HttpError(404, 'Solicitação de saque não encontrada.', 'WITHDRAWAL_NOT_FOUND');
          const current = withdrawals[index];
          if (current.status === targetStatus) return { withdrawal: current, balance: state.balance, duplicate: true };
          if (current.status !== 'pendente') {
            throw new HttpError(409, 'Esta solicitação de saque já foi processada.', 'WITHDRAWAL_ALREADY_PROCESSED');
          }
          if (!Number.isSafeInteger(current.amountCents) || current.amountCents < 3000 || current.amountCents > 10000) {
            throw new HttpError(409, 'Valor da solicitação de saque inválido.', 'INVALID_WITHDRAWAL_AMOUNT');
          }
          const balanceCents = balanceInCents(state.balance);
          const processedAt = new Date().toISOString();
          const cashEntry = approving ? createCycleCashEntry(owner, ownerEmail, 'Saque', current.amountCents) : null;
          if (supabaseStore) {
            let saved;
            try {
              saved = await supabaseStore.decideWithdrawal(ownerEmail, body.id, body.decision, cashEntry, processedAt);
            } catch (error) {
              if (error.code === '55P03') {
                throw new HttpError(409, 'Caixa em processamento. Tente novamente.', 'CASH_BUSY');
              }
              if (isRetroReserveConflict(error)) {
                throw new HttpError(409, 'O saque consumiria a reserva da retroalimentação.', 'MANUAL_QUEUE_RESERVE_PROTECTED');
              }
              console.error('Falha ao processar saque no Supabase:', error);
              throw new HttpError(503, 'Não foi possível processar o saque. Verifique o armazenamento e tente novamente.', 'WITHDRAWAL_DECISION_STORAGE_FAILED');
            }
            if (saved && saved.error === 'WITHDRAWAL_NOT_FOUND') {
              throw new HttpError(404, 'Solicitação de saque não encontrada.', saved.error);
            }
            if (saved && saved.error === 'WITHDRAWAL_ALREADY_PROCESSED') {
              throw new HttpError(409, 'Esta solicitação de saque já foi processada.', saved.error);
            }
            if (!saved || typeof saved.balance !== 'number' || !Array.isArray(saved.withdrawals) || !saved.withdrawal ||
                saved.withdrawal.id !== body.id || saved.withdrawal.status !== targetStatus) {
              throw new Error('Resposta inválida do armazenamento de saques.');
            }
            state.balance = saved.balance;
            owner.withdrawals = saved.withdrawals;
            try {
              await saveUsers(users, usersFilePath);
            } catch (error) {
              console.error('O saque foi processado no Supabase, mas a cópia local não pôde ser atualizada:', error);
            }
            return { withdrawal: saved.withdrawal, balance: saved.balance, duplicate: saved.duplicate === true };
          }
          const previousBalance = state.balance;
          const previousWithdrawals = owner.withdrawals;
          const previousCashEntries = users.cashPurchaseEntries;
          if (approving && previousCashEntries !== undefined && !Array.isArray(previousCashEntries)) {
            throw new Error('Lançamentos automáticos inválidos.');
          }
          if (approving) {
            const currentCash = await localCashBalances(users);
            if (localCashConsumesReserve(currentCash, current.amountCents, false)) {
              throw new HttpError(409, 'O saque consumiria a reserva da retroalimentação.', 'MANUAL_QUEUE_RESERVE_PROTECTED');
            }
          }
          const updated = { ...current, status: targetStatus, processedAt };
          owner.withdrawals = withdrawals.map((item, itemIndex) => (itemIndex === index ? updated : item));
          if (approving) users.cashPurchaseEntries = [...(previousCashEntries || []), cashEntry];
          else state.balance = (balanceCents + current.amountCents) / 100;
          try {
            await writeUsers(users);
          } catch (error) {
            state.balance = previousBalance;
            owner.withdrawals = previousWithdrawals;
            if (previousCashEntries === undefined) delete users.cashPurchaseEntries;
            else users.cashPurchaseEntries = previousCashEntries;
            console.error('Falha ao processar saque no armazenamento local:', error);
            throw new HttpError(503, 'Não foi possível processar o saque. Tente novamente.', 'WITHDRAWAL_DECISION_STORAGE_FAILED');
          }
          return { withdrawal: updated, balance: state.balance, duplicate: false };
        });
        for (const client of accountEventClients) {
          if (readSession(client.request, authenticatedSessions) === ownerEmail) client.response.write('data: bloqueio-atualizado\n\n');
        }
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/position-locks') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        if (![5, 10].includes(body.unitValue) || typeof body.locked !== 'boolean') {
          throw new HttpError(400, 'Informe o valor da posição e se ela deve ser bloqueada.', 'INVALID_POSITION_LOCK');
        }
        const next = normalizePositionLocks(positionLocks);
        next[body.unitValue] = body.locked;
        try {
          if (supabaseStore) {
            await supabaseStore.savePositionLocks(next);
          } else {
            users.positionLocks = next;
            await writeUsers(users);
          }
        } catch (error) {
          console.error('Falha ao salvar bloqueio de posições:', error);
          throw new HttpError(503, 'Não foi possível salvar o bloqueio de posições.', 'POSITION_LOCK_STORAGE_FAILED');
        }
        positionLocks = next;
        sendJson(response, 200, { positionLocks: next });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/admin/designer-update') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const admin = users.users[ADMIN_EMAIL] || users.users[email];
        sendJson(response, 200, { update: normalizeDesignerUpdate(admin.designerUpdate) });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/admin/designer-update') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        const body = await readBody(request);
        if (!body || !['all', 'targeted', 'off'].includes(body.mode) ||
            !['none', 'scheduled'].includes(body.scheduleMode)) {
          throw new HttpError(400, 'Escolha o público e o tipo de publicação da atualização.', 'INVALID_DESIGNER_UPDATE');
        }
        if (body.scheduleMode === 'scheduled' && body.mode !== 'all') {
          throw new HttpError(400, 'O agendamento está disponível somente para todos os usuários.', 'INVALID_DESIGNER_SCHEDULE');
        }
        const emails = Array.isArray(body.emails)
          ? [...new Set(body.emails.map(normalizeEmailAddress).filter(Boolean))]
          : [];
        const scheduledAt = body.scheduleMode === 'scheduled' ? Number(body.scheduledAt) : null;
        if (body.scheduleMode === 'scheduled' && (!Number.isFinite(scheduledAt) || scheduledAt <= Date.now())) {
          throw new HttpError(400, 'Informe uma data e horário futuros para a atualização.', 'INVALID_DESIGNER_SCHEDULE');
        }
        const update = normalizeDesignerUpdate({
          version: typeof body.version === 'string' && body.version.trim() ? body.version.trim() : `designer-${Date.now()}`,
          activeForAll: body.mode === 'all' && body.scheduleMode !== 'scheduled',
          targetedEmails: body.mode === 'targeted' ? emails : [],
          scheduledAt,
          scheduleMode: body.scheduleMode === 'scheduled' ? 'scheduled' : 'none'
        });
        if (body.mode === 'targeted' && !emails.length) {
          throw new HttpError(400, 'Informe pelo menos um e-mail para atualizar usuários específicos.', 'DESIGNER_TARGET_REQUIRED');
        }
        if (emails.some((target) => target.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target))) {
          throw new HttpError(400, 'Confira o formato dos e-mails informados.', 'INVALID_DESIGNER_TARGET');
        }
        const admin = users.users[ADMIN_EMAIL] || users.users[email];
        const previousUpdate = admin.designerUpdate;
        admin.designerUpdate = update;
        try {
          await persistUsers(users);
        } catch (error) {
          if (previousUpdate === undefined) delete admin.designerUpdate;
          else admin.designerUpdate = previousUpdate;
          throw error;
        }
        sendJson(response, 200, { update });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/designer-update/status') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na sua conta para continuar.', 'AUTHENTICATION_REQUIRED');
        }
        const admin = users.users[ADMIN_EMAIL];
        let update = normalizeDesignerUpdate(admin && admin.designerUpdate);
        if (update.scheduleMode === 'scheduled' && update.scheduledAt !== null && update.scheduledAt <= Date.now()) {
          update = { ...update, activeForAll: true, scheduleMode: 'none', scheduledAt: null, targetedEmails: [] };
          if (admin) {
            admin.designerUpdate = update;
            await persistUsers(users).catch((error) => console.error('Falha ao confirmar atualização agendada:', error));
          }
        }
        const shouldApply = update.activeForAll ||
          (update.scheduleMode === 'scheduled' && update.scheduledAt !== null && update.scheduledAt <= Date.now()) ||
          update.targetedEmails.includes(normalizeEmailAddress(email));
        sendJson(response, 200, { ...update, shouldApply });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/admin/overview') {
        if (!email || !users.users[email]) {
          throw new HttpError(401, 'Entre na conta de ADM para continuar.', 'ADMIN_AUTHENTICATION_REQUIRED');
        }
        if (!isAuthorizedAdministrator(users.users[email], email)) {
          throw new HttpError(403, 'Acesso restrito à conta de ADM.', 'ADMIN_ACCESS_REQUIRED');
        }
        let referralCodesAdded = false;
        for (const user of Object.values(users.users)) {
          if (!user.referralCode) {
            user.referralCode = createReferralCode(users);
            referralCodesAdded = true;
          }
          if (!Array.isArray(user.referrals)) user.referrals = [];
        }
        if (referralCodesAdded) await persistUsers(users);
        const cycleQueueList = { 5: [], 10: [] };
        const queueList = buildQueues(users, cycleQueueList);
        const { operationalQueue, retroCheckoutError } = await withStoreWrite(async () => {
          const seenHeads = new Set();
          const queue = (await getOperationalQueue(users)).map((entry) => {
            const key = `${entry.unitValue}:${entry.stage}`;
            if (seenHeads.has(key)) return entry;
            seenHeads.add(key);
            const owner = users.users[entry.email];
            if (!owner || !owner.state) throw new Error('Proprietário da posição operacional não encontrado.');
            return { ...entry, accountedAmountCents: getOperationalAmountCents(owner.state, entry) };
          });
          try {
            const submissions = await getRetroCheckoutSubmissions(users, queue);
            return { operationalQueue: queue.map((entry) => ({
              ...entry, retroCheckoutSubmitted: submissions.some((item) =>
                item.id === entry.id && item.revision === entry.revision)
            })), retroCheckoutError: null };
          } catch (error) {
            console.error('Falha ao consultar envios do checkout da retroalimentação:', error);
            return { operationalQueue: queue, retroCheckoutError: 'Não foi possível consultar os envios da retroalimentação.' };
          }
        });
        sendJson(response, 200, {
          newYearCampaign: normalizeNewYearCampaignConfig(users.newYearCampaign),
          maintenance: normalizeMaintenanceConfig(users.users[ADMIN_EMAIL]?.maintenanceConfig),
          queueList,
          positionLocks: normalizePositionLocks(positionLocks),
          cycleQueueList,
          operationalQueue,
          retroCheckoutError,
          extraPaymentPlans: getExtraPaymentPlans(users, cycleQueueList),
          users: Object.entries(users.users).map(([userEmail, user]) => ({
            ...getAdminUserOverview(userEmail, user),
            referrals: getReferralUsers(users, userEmail, user)
          })),
          paymentPlans: [
            ...PAYMENT_PLAN_AMOUNTS.map((amount) => ({
              unitValue: amount,
              ...users.paymentPlans[amount],
              qrCodeConfigured: Boolean(users.paymentPlans[amount].qrCodeSrc),
              copyPasteConfigured: Boolean(users.paymentPlans[amount].copyPasteCode)
            }))
          ]
        });
        return;
      }

      if (!url.pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: 'Rota não encontrada.' });
        return;
      }

      if (!email || !users.users[email]) {
        sendJson(response, 401, { error: 'Entre na sua conta para continuar.' });
        return;
      }

      const user = users.users[email];
      const state = user.state || (user.state = createInitialState());
      const depositLock = getDepositLock(state);
      const isDepositFlow =
        (request.method === 'GET' && (url.pathname === '/api/state' || /^\/api\/payment-plans\/[1-9]\d*$/.test(url.pathname))) ||
        (request.method === 'POST' && url.pathname === '/api/positions');
      if (depositLock.active && !isDepositFlow) {
        throw new HttpError(
          423,
          `Sua conta está temporariamente bloqueada. Para liberar o acesso, realize o depósito de R$ ${depositLock.amount} e aguarde a confirmação do administrador.`,
          'ACCOUNT_DEPOSIT_LOCKED',
          { depositLock }
        );
      }

      if (request.method === 'POST' &&
          ['/api/retro-checkout/preview', '/api/retro-checkout/send'].includes(url.pathname)) {
        const body = await readBody(request);
        const submit = url.pathname.endsWith('/send');
        if (!body || typeof body.id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.id) ||
            !Number.isSafeInteger(body.revision) || body.revision < 0 ||
            (submit && (!Number.isSafeInteger(body.quantity) || body.quantity < 1 || body.quantity > 3))) {
          throw new HttpError(400, 'Identificação da fatura inválida.', 'INVALID_RETRO_CHECKOUT');
        }
        const result = await withStoreWrite(async () => {
          const generation = typeof user.accountGeneration === 'string' ? user.accountGeneration.trim() : '';
          let quantity;
          let duplicate = false;
          let checkoutUrl = '';
          if (supabaseStore) {
            try {
              const plans = await supabaseStore.loadCurrentCheckoutPlans();
              if (submit) {
                checkoutUrl = getCheckoutUrl(plans, 5, body.quantity);
                if (!checkoutUrl) {
                  throw new HttpError(409, 'O link de checkout deste valor não foi configurado pelo ADM.', 'RETRO_CHECKOUT_NOT_CONFIGURED');
                }
                if (!isValidCheckoutUrl(checkoutUrl)) throw new Error('Checkout configurado inválido.');
              }
              const saved = await supabaseStore.retroCheckout(body.id, body.revision, email, generation,
                submit, submit ? body.quantity : null, checkoutUrl);
              if (!saved || !Number.isSafeInteger(saved.quantity) || saved.quantity < 1 || saved.quantity > 3 ||
                  typeof saved.duplicate !== 'boolean' || (submit && saved.quantity !== body.quantity)) {
                throw new Error('Resposta inválida do checkout.');
              }
              quantity = saved.quantity;
              duplicate = saved.duplicate;
              if (!submit) checkoutUrl = getCheckoutUrl(plans, 5, quantity);
            } catch (error) {
              if (error instanceof HttpError) throw error;
              console.error('Falha ao consultar checkout da retroalimentação:', error);
              if (error.status === 400) {
                throw new HttpError(409, 'Posição, valor ou checkout alterado. Atualize a fila.', 'RETRO_CHECKOUT_CONFLICT');
              }
              throw new HttpError(503, 'Fatura indisponível. Verifique a migração de checkout e a configuração Pix.', 'RETRO_CHECKOUT_UNAVAILABLE');
            }
          } else {
            const queue = await getOperationalQueue(users);
            const entry = queue.find((item) => item.id === body.id);
            if (!entry || entry.email !== email || entry.unitValue !== 5 || entry.stage !== 'retro' ||
                !entry.blocked || entry.revision !== body.revision) {
              throw new HttpError(409, 'Posição alterada. Atualize a fila.', 'RETRO_CHECKOUT_CONFLICT');
            }
            quantity = initialQuantity(user.state, entry);
            checkoutUrl = getCheckoutUrl(users.paymentPlans, 5, quantity);
            if (checkoutUrl && !isValidCheckoutUrl(checkoutUrl)) throw new Error('Checkout configurado inválido.');
            if (submit) {
              if (quantity !== body.quantity) throw new HttpError(409, 'Valor alterado. Atualize a fatura.', 'RETRO_CHECKOUT_CONFLICT');
              if (!checkoutUrl) throw new HttpError(409, 'O link de checkout deste valor não foi configurado pelo ADM.', 'RETRO_CHECKOUT_NOT_CONFIGURED');
              const previousSubmissions = users.retroCheckoutSubmissions;
              const submissions = previousSubmissions === undefined ? [] : previousSubmissions;
              if (!Array.isArray(submissions)) throw new Error('Envios de checkout inválidos.');
              const previous = submissions.find((item) => item.id === body.id && item.revision === body.revision);
              if (previous) {
                if (previous.email !== email || previous.generation !== generation || previous.quantity !== quantity) {
                  throw new Error('Envio existente exige revisão.');
                }
                duplicate = true;
              } else {
                users.retroCheckoutSubmissions = [...submissions, {
                  id: body.id, revision: body.revision, email, generation, quantity, submittedAt: new Date().toISOString()
                }];
                try {
                  await saveUsers(users, usersFilePath);
                } catch (error) {
                  if (previousSubmissions === undefined) delete users.retroCheckoutSubmissions;
                  else users.retroCheckoutSubmissions = previousSubmissions;
                  throw error;
                }
              }
            }
          }
          return { quantity, duplicate, checkoutUrl };
        });
        if (submit && !result.duplicate) notifyAutomaticChange();
        sendJson(response, 200, {
          quantity: result.quantity, amount: 5 * result.quantity, profit: 10 * result.quantity,
          configured: Boolean(result.checkoutUrl),
          ...(submit ? { checkoutUrl: result.checkoutUrl, duplicate: result.duplicate } : {})
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/withdrawal-lock') {
        const state = await withStoreWrite(async () => ({
          globalBlocked: await getGlobalWithdrawalLock(users),
          blocked: await isWithdrawalBlocked(users, email)
        }));
        sendJson(response, 200, state);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/withdrawals') {
        const owner = (await loadCurrentUsers(users)).users[email];
        // Somente os campos do histórico: a chave Pix não vai para o painel do usuário.
        const withdrawals = (Array.isArray(owner?.withdrawals) ? owner.withdrawals : [])
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({
            id: item.id,
            createdAt: item.createdAt || item.date || null,
            origin: item.origin || null,
            amountCents: Number.isFinite(item.amountCents) ? item.amountCents : Math.round(Number(item.amount) * 100),
            status: item.status
          }))
          .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
        sendJson(response, 200, { withdrawals });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/withdrawals') {
        const body = await readBody(request);
        const result = await withStoreWrite(async () => {
          if (await getGlobalWithdrawalLock(users)) {
            throw new HttpError(423, 'Saque recusado por não estar no horário correto.', 'WITHDRAWAL_SCHEDULE_BLOCKED');
          }
          requireSimulationMode();
          const { requestId, amountCents } = validateWithdrawal(body);
          if (await isWithdrawalBlocked(users, email)) {
            throw new HttpError(423, 'Saques bloqueados enquanto sua posição for a primeira da retroalimentação.', 'WITHDRAWAL_RETRO_BLOCKED');
          }
          const currentState = user.state;
          if (!currentState || typeof currentState !== 'object') throw new Error('Estado da conta inválido.');
          if (user.withdrawals !== undefined && !Array.isArray(user.withdrawals)) {
            throw new Error('Histórico de saques inválido.');
          }
          const withdrawals = user.withdrawals || [];
          const previous = withdrawals.find((item) => item && item.id === requestId);
          if (previous) {
            if (previous.amountCents !== amountCents) {
              throw new HttpError(409, 'Este identificador já foi usado para outro valor.', 'WITHDRAWAL_ID_REUSED');
            }
            return { withdrawal: previous, balance: currentState.balance, duplicate: true };
          }
          if (!user.pixKey || typeof user.pixKey.value !== 'string' || !isValidPixKey(user.pixKey.type, user.pixKey.value)) {
            throw new HttpError(400, 'Sua conta precisa de uma chave Pix válida cadastrada.', 'WITHDRAWAL_PIX_REQUIRED');
          }
          const balanceCents = balanceInCents(currentState.balance);
          if (!supabaseStore && amountCents > balanceCents) {
            throw new HttpError(400, 'Saldo disponível insuficiente para este saque simulado.', 'WITHDRAWAL_INSUFFICIENT_BALANCE');
          }
          const feeCents = Math.floor((amountCents * 6 + 50) / 100);
          const withdrawal = {
            id: requestId,
            amount: amountCents / 100,
            amountCents,
            fee: feeCents / 100,
            netAmount: (amountCents - feeCents) / 100,
            pixKey: { ...user.pixKey },
            status: 'pendente',
            simulated: true,
            createdAt: new Date().toISOString()
          };
          const previousBalance = currentState.balance;
          const previousWithdrawals = user.withdrawals;
          if (supabaseStore) {
            let saved;
            try {
              saved = await supabaseStore.registerWithdrawal(email, previousBalance, user.pixKey, withdrawal);
            } catch (error) {
              console.error('Falha ao registrar saque simulado no Supabase:', error);
              throw new HttpError(503, 'Não foi possível registrar o saque simulado. Verifique o armazenamento e tente novamente.', 'WITHDRAWAL_STORAGE_FAILED');
            }
            if (saved && saved.error === 'WITHDRAWAL_SCHEDULE_BLOCKED') {
              throw new HttpError(423, 'Saque recusado por não estar no horário correto.', saved.error);
            }
            if (saved && saved.error === 'WITHDRAWAL_RETRO_BLOCKED') {
              throw new HttpError(423, 'Saques bloqueados enquanto sua posição for a primeira da retroalimentação.', saved.error);
            }
            if (saved && saved.error === 'WITHDRAWAL_INSUFFICIENT_BALANCE') {
              throw new HttpError(400, 'Saldo disponível insuficiente para este saque simulado.', saved.error);
            }
            if (saved && saved.error === 'WITHDRAWAL_ID_REUSED') {
              throw new HttpError(409, 'Este identificador já foi usado para outro valor.', saved.error);
            }
            if (!saved || typeof saved.balance !== 'number' || !Array.isArray(saved.withdrawals) || !saved.withdrawal ||
                saved.withdrawal.id !== requestId || saved.withdrawal.amountCents !== amountCents) {
              throw new Error('Resposta inválida do armazenamento de saques.');
            }
            currentState.balance = saved.balance;
            user.withdrawals = saved.withdrawals;
            try {
              await saveUsers(users, usersFilePath);
            } catch (error) {
              console.error('O saque simulado foi salvo no Supabase, mas a cópia local não pôde ser atualizada:', error);
            }
            return { withdrawal: saved.withdrawal, balance: saved.balance, duplicate: saved.duplicate };
          }
          currentState.balance = (balanceCents - amountCents) / 100;
          user.withdrawals = [...withdrawals, withdrawal];
          try {
            await writeUsers(users);
          } catch (error) {
            currentState.balance = previousBalance;
            if (previousWithdrawals === undefined) delete user.withdrawals;
            else user.withdrawals = previousWithdrawals;
            console.error('Falha ao registrar saque simulado no armazenamento local:', error);
            throw new HttpError(503, 'Não foi possível registrar o saque simulado. Tente novamente.', 'WITHDRAWAL_STORAGE_FAILED');
          }
          return { withdrawal, balance: currentState.balance, duplicate: false };
        });
        sendJson(response, result.duplicate ? 200 : 201, result);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/position-locks') {
        sendJson(response, 200, normalizePositionLocks(positionLocks));
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/queues') {
        const queues = buildQueues(users);
        const operational = await withStoreWrite(() => getOperationalQueue(users));
        const toOperationalView = (unitValue, stage) => operational
          .filter((entry) => entry.unitValue === unitValue && entry.stage === stage)
          .map((entry, index) => ({
            position: index + 1, name: entry.name, isMine: entry.email === email,
            entryType: stage === 'initial' ? 'purchase' : 'reentry',
            purchasedPositions: entry.purchasedPositions, blocked: entry.blocked,
            ...(entry.email === email && unitValue === 5 && stage === 'retro' && index === 0
              ? { checkoutPosition: { id: entry.id, revision: entry.revision } } : {})
          }));
        const retro = queues[5].filter((entry) =>
          entry.entryType === 'reentry' && entry.manualRetro === true && entry.position !== null && !entry.deleted);
        const history = (entries, list) => entries.map((entry) => {
          const position = list.find((item) => item.entryType === 'reentry' &&
            item.email === email && item.purchaseId === entry.id);
          return {
            approvedAt: entry.approvedAt,
            purchasedPositions: entry.quantity === undefined ? 1 : entry.quantity,
            position: position ? position.position : null,
            status: isCycleDeleted(user.state, 'reentry', entry.id, 0, entry.approvedAt)
              ? 'removida' : entry.stage3Approved ? 'concluida' : 'aguardando'
          };
        });
        const reentries = getCycleReentries(user.state);
        sendJson(response, 200, {
          5: toOperationalView(5, 'initial'),
          retro5: toOperationalView(5, 'retro'),
          legacy5: [],
          retro5History: history(reentries.filter((entry) => entry.manualRetro === true),
            retro.map((entry, index) => ({ ...entry, position: index + 1 }))),
          legacy5History: history(reentries.filter((entry) => entry.unitValue === 5 && entry.manualRetro !== true), queues[5]),
          retro10History: history(reentries.filter((entry) => entry.unitValue === 10), queues[10]),
          10: [...toOperationalView(10, 'initial'), ...toOperationalView(10, 'retro')]
        });
        return;
      }

      const paymentPlanMatch = url.pathname.match(/^\/api\/payment-plans\/([1-9]\d*)$/);
      if (request.method === 'GET' && paymentPlanMatch) {
        const amount = Number(paymentPlanMatch[1]);
        if (depositLock.active && depositLock.kind === 'manual' && amount !== depositLock.amount) {
          throw new HttpError(423, 'Apenas o Pix correspondente ao bloqueio está disponível.', 'ACCOUNT_DEPOSIT_LOCKED', { depositLock });
        }
        if (depositLock.active && depositLock.kind === 'manual' && url.searchParams.has('unitValue') &&
            url.searchParams.get('unitValue') !== String(depositLock.unitValue)) {
          throw new HttpError(423, 'Apenas o pagamento correspondente ao bloqueio está disponível.', 'ACCOUNT_DEPOSIT_LOCKED', { depositLock });
        }
        if (!Number.isSafeInteger(amount) || (amount !== 30 && !Object.hasOwn(users.paymentPlans, amount))) {
          throw new HttpError(404, 'Configuração Pix não encontrada para este valor.', 'PAYMENT_PLAN_NOT_FOUND');
        }
        const unitValue = url.searchParams.get('unitValue');
        const quantity = unitValue === null ? null : amount / Number(unitValue);
        sendJson(response, 200, {
          paymentPlan: {
            amount,
            ...(users.paymentPlans[amount] || { qrCodeSrc: '', copyPasteCode: '' }),
            ...(unitValue === null ? {} : { checkout_url: getCheckoutUrl(users.paymentPlans, Number(unitValue), quantity) })
          }
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/state') {
        const result = await withStoreWrite(async () => {
          const currentState = user.state;
          const now = new Date();
          getPositionPurchaseCooldown(currentState, now.getTime());
          const dailyPositionCount = getDailyPositionCount(currentState, now);
          await writeUsers(users);
          return {
            ...currentState,
            dailyPositionCount,
            dailyPositionLimit: 15,
            purchaseSummary: getPositionPurchaseSummary(currentState),
            depositLock: getDepositLock(currentState),
            recommitment: getRecommitmentStatus(user),
            entryCredits: ENTRY_CREDITS,
            returnCredits: RETURN_CREDITS,
            disclaimer: 'Simulação educativa: créditos fictícios sem valor monetário.'
          };
        });
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/positions') {
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'Informe uma quantidade válida de posições.', 'INVALID_POSITION_AMOUNT');
        }
        const amount = body.amount === undefined ? 1 : body.amount;
        const positionValue = body.positionValue === undefined ? 5 : body.positionValue;
        const confirmationId = body.confirmationId;
        if (
          confirmationId !== undefined &&
          (typeof confirmationId !== 'string' || !confirmationId.trim() || confirmationId.length > 128)
        ) {
          throw new HttpError(400, 'Identificador de confirmação inválido.', 'INVALID_CONFIRMATION_ID');
        }
        const result = await withStoreWrite(async () => {
          const currentState = user.state;
          const now = new Date();
          const currentLock = getDepositLock(currentState);
          const stage3Block = currentLock.stage3Checkout ? currentState.manualCycleBlock : null;
          const lockedAmount = currentLock.active && amount === currentLock.quantity &&
            positionValue === currentLock.unitValue;
          const validPaymentRequest = Number.isSafeInteger(amount) && amount >= 1 &&
            [5, 10].includes(positionValue) &&
            (amount <= (positionValue === 5 ? 3 : 2) || lockedAmount);
          if (!validPaymentRequest) {
            throw new HttpError(400, 'Escolha de 1 a 3 posições de R$ 5 ou de 1 a 2 posições de R$ 10.', 'INVALID_POSITION_AMOUNT');
          }
          const checkoutUrl = getCheckoutUrl(users.paymentPlans, positionValue, amount);
          if (validPaymentRequest && (body.requirePayment === true || stage3Block) &&
              !hasPaymentForPosition(users.paymentPlans, positionValue, amount)) {
            throw new HttpError(409, 'Configure o checkout ou Pix correspondente antes de continuar.', 'PAYMENT_NOT_CONFIGURED');
          }
          const plan = users.paymentPlans[positionValue * amount];
          const paymentPlan = body.requirePayment === true && validPaymentRequest ? {
            amount: positionValue * amount,
            qrCodeSrc: plan && plan.qrCodeSrc || '',
            copyPasteCode: plan && plan.copyPasteCode || '',
            checkout_url: checkoutUrl
          } : undefined;
          if (stage3Block && (body.unlockDeclaration !== true || amount !== stage3Block.quantity ||
              positionValue !== stage3Block.unitValue)) {
            throw new HttpError(409, 'Confirme o pagamento correspondente ao bloqueio.', 'DEPOSIT_REQUIRED');
          }
          if (confirmationId !== undefined && Array.isArray(currentState.positionPurchases)) {
            const previousPurchase = currentState.positionPurchases.find(
              (purchase) => purchase.confirmationId === confirmationId
            );
            if (previousPurchase) {
              if (stage3Block && previousPurchase.cycleUnlockBlockId === stage3Block.id &&
                  previousPurchase.status === 'rejeitado') {
                throw new HttpError(409, 'A solicitação anterior foi recusada. Envie uma nova declaração.', 'CYCLE_CHECKOUT_REJECTED');
              }
              if ((previousPurchase.cycleUnlockBlockId ? previousPurchase.paymentQuantity : previousPurchase.quantity) !== amount ||
                  previousPurchase.unitValue !== positionValue ||
                  (stage3Block && previousPurchase.cycleUnlockBlockId !== stage3Block.id)) {
                throw new HttpError(409, 'Este identificador já foi usado em outra compra.', 'CONFIRMATION_ID_REUSED');
              }
              await writeUsers(users);
              return { status: 200, state: {
                ...currentState,
                checkout_url: previousPurchase.checkout_url || getCheckoutUrl(users.paymentPlans, positionValue, amount),
                ...(paymentPlan ? { paymentPlan } : {}),
                dailyPositionCount: getDailyPositionCount(currentState, now),
                dailyPositionLimit: 15,
                purchaseSummary: getPositionPurchaseSummary(currentState)
              } };
            }
          }
          if (stage3Block && Array.isArray(currentState.positionPurchases) &&
              currentState.positionPurchases.some((purchase) =>
                purchase.cycleUnlockBlockId === stage3Block.id && purchase.status === 'pendente')) {
            return { status: 200, state: {
              ...currentState,
              checkout_url: getCheckoutUrl(users.paymentPlans, positionValue, amount),
              dailyPositionCount: getDailyPositionCount(currentState, now),
              dailyPositionLimit: 15,
              purchaseSummary: getPositionPurchaseSummary(currentState)
            } };
          }
          if (!stage3Block && positionLocks[positionValue] === true) {
            throw new HttpError(
              423,
              `A compra de posições de R$ ${positionValue} está bloqueada pelo administrador.`,
              'POSITION_LOCKED',
              { unitValue: positionValue }
            );
          }
          const activeCooldown = getPositionPurchaseCooldown(currentState, now.getTime());
          if (activeCooldown && !stage3Block) {
            throw new HttpError(
              429,
              'Aguarde a contagem para fazer sua próxima compra de posição.',
              'POSITION_PURCHASE_COOLDOWN',
              {
                positionPurchaseCooldownStartedAt: activeCooldown.startedAt,
                positionPurchaseCooldownUntil: activeCooldown.until
              }
            );
          }
          if (body.requireCheckout === true && !checkoutUrl && validPaymentRequest) {
            throw new HttpError(409, 'O checkout para esta compra ainda não foi configurado pelo ADM.', 'CHECKOUT_NOT_CONFIGURED');
          }
          const previousState = stage3Block ? structuredClone(currentState) : null;
          try {
            startPosition(currentState, now, amount, positionValue, confirmationId, stage3Block ? stage3Block.id : '');
            if (checkoutUrl) currentState.positionPurchases[currentState.positionPurchases.length - 1].checkout_url = checkoutUrl;
            currentState.positionPurchaseCooldownStartedAt = now.getTime();
            currentState.positionPurchaseCooldownUntil =
              currentState.positionPurchaseCooldownStartedAt + POSITION_PURCHASE_COOLDOWN_MS;
            await writeUsers(users);
          } catch (error) {
            if (previousState) {
              user.state = previousState;
              if (supabaseStore) markUncertainSupabaseMutation(error);
            }
            throw error;
          }
          return { status: 201, state: {
            ...currentState,
            checkout_url: checkoutUrl,
            ...(paymentPlan ? { paymentPlan } : {}),
            dailyPositionCount: getDailyPositionCount(currentState, now),
            dailyPositionLimit: 15,
            purchaseSummary: getPositionPurchaseSummary(currentState)
          } };
        });
        sendJson(response, result.status, result.state);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/continue') {
        requireSimulationMode();
        const result = await withStoreWrite(async () => {
          const currentState = user.state;
          const lock = getDepositLock(currentState);
          if (lock.active) {
            throw new HttpError(423, 'Realize o depósito pendente e aguarde a confirmação do administrador.', 'ACCOUNT_DEPOSIT_LOCKED', { depositLock: lock });
          }
          continueSimulation(currentState);
          await writeUsers(users);
          return currentState;
        });
        sendJson(response, 201, result);
        return;
      }

      const returnMatch = url.pathname.match(/^\/api\/positions\/(\d+)\/return$/);
      if (request.method === 'POST' && returnMatch) {
        requireSimulationMode();
        await withStoreWrite(async () => {
          simulateReturn(user.state, Number(returnMatch[1]));
          await writeUsers(users);
        });
        sendJson(response, 200, user.state);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/reset') {
        requireSimulationMode();
        await readBody(request);
        await withStoreWrite(async () => {
          const dailyPositionPurchases = Array.isArray(user.state.dailyPositionPurchases)
            ? user.state.dailyPositionPurchases
            : [];
          const activeCooldown = getPositionPurchaseCooldown(user.state);
          const manualCycleBlock = user.state.manualCycleBlock;
          const cycleDeletions = user.state.cycleDeletions;
          user.state = createInitialState();
          user.state.dailyPositionPurchases = dailyPositionPurchases;
          if (manualCycleBlock !== undefined) user.state.manualCycleBlock = manualCycleBlock;
          if (cycleDeletions !== undefined) user.state.cycleDeletions = cycleDeletions;
          if (activeCooldown) {
            user.state.positionPurchaseCooldownStartedAt = activeCooldown.startedAt;
            user.state.positionPurchaseCooldownUntil = activeCooldown.until;
          }
          await writeUsers(users);
        });
        const freshState = user.state;
        sendJson(response, 200, freshState);
        return;
      }

      sendJson(response, 404, { error: 'Rota não encontrada.' });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message, code: error.code, ...error.details });
        return;
      }
      console.error('Erro ao processar requisição:', error);
      sendJson(response, 500, { error: 'Erro interno ao processar a simulação.' });
    }
  });

  let purchaseHistoryCleanupTimer;
  server.on('listening', () => {
    purchaseHistoryCleanupTimer = setInterval(() => {
      runPurchaseHistoryCleanup().catch((error) => {
        console.error('Falha na limpeza automática do histórico de compras:', error);
      });
    }, cleanupInterval * 60 * 1000);
    purchaseHistoryCleanupTimer.unref();
  });
  server.on('close', () => clearInterval(purchaseHistoryCleanupTimer));
  return server;
}

if (require.main === module) {
  const server = createServer();
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`A porta ${PORT} já está em uso. Encerre o processo anterior que a utiliza (Get-NetTCPConnection -LocalPort ${PORT}; Stop-Process -Id <PID>) ou escolha outra porta definindo PORT.`);
      process.exitCode = 1;
      return;
    }
    throw error;
  });
  server.listen(PORT, HOST, () => {
    console.log(`Simulador local disponível em http://${HOST}:${PORT}`);
  });
}

module.exports = {
  ENTRY_CREDITS,
  RETURN_CREDITS,
  createServer,
  createInitialState,
  continueSimulation,
  simulateReturn,
  startPosition,
  getDepositRequirement,
  getDepositLock
};
