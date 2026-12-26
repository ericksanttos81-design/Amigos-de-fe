const { randomUUID } = require('node:crypto');

function keyFor(entry) {
  return JSON.stringify([entry.email, entry.accountGeneration, entry.entryType, entry.purchaseId,
    entry.purchasePositionIndex, entry.approvedAt]);
}

function compareSource(a, b) {
  return a.approvedAt - b.approvedAt ||
    (a.email < b.email ? -1 : a.email > b.email ? 1 : 0) ||
    (a.entryType < b.entryType ? -1 : a.entryType > b.entryType ? 1 : 0) ||
    (a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0) ||
    a.purchasePositionIndex - b.purchasePositionIndex;
}

function syncQueueMovements(store, queues) {
  const previous = store.operationalQueue;
  if (previous !== undefined && (!previous || !Array.isArray(previous.entries) ||
      !Number.isSafeInteger(previous.nextOrder) || previous.nextOrder < 1)) {
    throw new Error('Dados da fila operacional inválidos.');
  }
  const state = previous ? structuredClone(previous) : { nextOrder: 1, entries: [] };
  const entries = new Map();
  const ids = new Set();
  const orders = new Set();
  for (const entry of state.entries) {
    if (!entry || typeof entry.key !== 'string' || typeof entry.id !== 'string' || !entry.id ||
        !['initial', 'retro'].includes(entry.stage) ||
        !Number.isSafeInteger(entry.order) || entry.order < 1 || entry.order >= state.nextOrder ||
        !Number.isSafeInteger(entry.revision) || entry.revision < 0 ||
        typeof entry.active !== 'boolean' || ![5, 10].includes(entry.unitValue) || entries.has(entry.key) ||
        ids.has(entry.id) || orders.has(entry.order)) {
      throw new Error('Posição da fila operacional inválida ou duplicada.');
    }
    entries.set(entry.key, entry);
    ids.add(entry.id);
    orders.add(entry.order);
  }
  const candidates = [5, 10].flatMap((unitValue) =>
    queues[unitValue].map((entry) => ({ ...entry, unitValue }))).sort(compareSource);
  const active = new Set();
  const result = [];
  for (const candidate of candidates) {
    const owner = store.users[candidate.email];
    if (!owner) throw new Error('Proprietário da posição não encontrado.');
    candidate.accountGeneration = typeof owner.accountGeneration === 'string' ? owner.accountGeneration.trim() : '';
    if (!candidate.email || !['purchase', 'reentry'].includes(candidate.entryType) ||
        typeof candidate.purchaseId !== 'string' || !candidate.purchaseId ||
        !Number.isSafeInteger(candidate.purchasePositionIndex) || candidate.purchasePositionIndex < 0 ||
        !Number.isSafeInteger(candidate.approvedAt) || candidate.approvedAt < 0 ||
        !Number.isSafeInteger(candidate.purchasedPositions) || candidate.purchasedPositions < 1) {
      throw new Error('Origem inválida na fila operacional.');
    }
    const key = keyFor(candidate);
    if (active.has(key)) throw new Error('Identificação duplicada na fila operacional.');
    active.add(key);
    let entry = entries.get(key);
    if (!entry) {
      entry = { key, id: randomUUID(), active: true, unitValue: candidate.unitValue,
        stage: candidate.entryType === 'purchase' ? 'initial' : 'retro',
        order: state.nextOrder++, revision: 0 };
      state.entries.push(entry);
      entries.set(key, entry);
    } else if (entry.unitValue !== candidate.unitValue) {
      throw new Error('Valor da origem da fila operacional foi alterado.');
    } else if (!entry.active) {
      entry.active = true;
      entry.stage = candidate.entryType === 'purchase' ? 'initial' : 'retro';
      entry.order = state.nextOrder++;
      entry.revision++;
      delete entry.lastRevision;
      delete entry.lastStage;
    }
    if (!Number.isSafeInteger(state.nextOrder)) throw new Error('Ordem da fila operacional esgotada.');
    result.push({ ...candidate, id: entry.id, stage: entry.stage,
      order: entry.order, revision: entry.revision });
  }
  for (const entry of state.entries) {
    if (entry.active && !active.has(entry.key)) entry.active = false;
  }
  result.sort((a, b) => a.order - b.order);
  return { state, entries: result, changed: JSON.stringify(previous) !== JSON.stringify(state) };
}

function moveQueuePosition(state, entries, id, revision, stage) {
  const entry = entries.find((item) => item.id === id);
  const stored = state.entries.find((item) => item.id === id);
  if (!entry || !stored || !stored.active) return { error: 'Posição não encontrada. Atualize a fila.' };
  if (entry.revision !== revision || entry.stage !== stage) {
    if (stored.lastRevision === revision && stored.lastStage === stage) return { duplicate: true };
    return { error: 'A posição foi alterada. Atualize a fila.' };
  }
  const head = entries.find((item) => item.unitValue === entry.unitValue && item.stage === stage);
  if (!head || head.id !== id) return { error: 'Somente a primeira posição da fila pode ser aprovada.' };
  if (!Number.isSafeInteger(state.nextOrder + 1)) throw new Error('Ordem da fila operacional esgotada.');
  stored.lastRevision = revision;
  stored.lastStage = stage;
  stored.stage = stage === 'initial' ? 'retro' : 'initial';
  stored.order = state.nextOrder++;
  stored.revision++;
  return { duplicate: false };
}

module.exports = { syncQueueMovements, moveQueuePosition };
