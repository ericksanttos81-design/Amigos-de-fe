function initialQuantity(state, entry) {
  const purchases = state.positionPurchases === undefined ? [] : state.positionPurchases;
  const reentries = state.cycleReentries === undefined ? [] : state.cycleReentries;
  if (!Array.isArray(purchases) || !Array.isArray(reentries)) {
    throw new Error('Histórico da posição inválido.');
  }
  let type = entry.sourceType;
  let id = entry.sourceId;
  const seen = new Set();
  while (type === 'reentry') {
    if (seen.has(id)) throw new Error('Origem circular da posição.');
    seen.add(id);
    const matches = reentries.filter((item) => item && item.id === id);
    if (matches.length > 1) throw new Error('Origem duplicada da posição.');
    if (!matches.length) return 1;
    const source = matches[0];
    if (source.unitValue !== 5 || !['purchase', 'reentry'].includes(source.sourceType) ||
        typeof source.sourceId !== 'string' || !source.sourceId) {
      throw new Error('Origem da posição inválida.');
    }
    type = source.sourceType;
    id = source.sourceId;
  }
  if (type !== 'purchase') throw new Error('Origem da posição inválida.');
  const matches = purchases.filter((item) => item && item.id === id);
  if (matches.length > 1) throw new Error('Compra de origem duplicada.');
  if (!matches.length) return 1;
  const purchase = matches[0];
  if (purchase.unitValue !== 5 || purchase.status !== 'aprovado') {
    throw new Error('Compra de origem inválida.');
  }
  const quantity = purchase.cycleRestartQueue === true ? purchase.cycleRestartQuantity : purchase.quantity;
  if (quantity === undefined || quantity === null) return 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 3) {
    throw new Error('Quantidade inicial da posição inválida.');
  }
  return purchase.consolidatedQueue === true ? quantity : 1;
}

module.exports = { initialQuantity };
