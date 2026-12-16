const formatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function localParts(date) {
  return Object.fromEntries(formatter.formatToParts(date)
    .filter((part) => part.type !== 'literal')
    .map((part) => [part.type, Number(part.value)]));
}

function localMidnight(year, month, day) {
  const target = Date.UTC(year, month - 1, day);
  let timestamp = target;
  for (let i = 0; i < 4; i++) {
    const parts = localParts(new Date(timestamp));
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const correction = target - represented;
    if (!correction) return timestamp;
    timestamp += correction;
  }
  throw new Error('Não foi possível calcular a meia-noite em São Paulo.');
}

function occurrence(weekday, now, next) {
  const parts = localParts(new Date(now));
  const calendar = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const delta = next
    ? (weekday - calendar.getUTCDay() + 7) % 7
    : -((calendar.getUTCDay() - weekday + 7) % 7);
  calendar.setUTCDate(calendar.getUTCDate() + delta);
  let result = localMidnight(calendar.getUTCFullYear(), calendar.getUTCMonth() + 1, calendar.getUTCDate());
  if (next && result <= now) {
    calendar.setUTCDate(calendar.getUTCDate() + 7);
    result = localMidnight(calendar.getUTCFullYear(), calendar.getUTCMonth() + 1, calendar.getUTCDate());
  }
  return result;
}

function pixAmountCents(payload) {
  const bytes = Buffer.from(payload, 'utf8');
  let offset = 0;
  let amount = null;
  while (offset < bytes.length) {
    const header = bytes.subarray(offset, offset + 4).toString('latin1');
    if (!/^\d{4}$/.test(header)) throw new Error('Código Pix inválido.');
    const length = Number(header.slice(2));
    const valueBytes = bytes.subarray(offset + 4, offset + 4 + length);
    if (valueBytes.length !== length) throw new Error('Código Pix incompleto.');
    const value = valueBytes.toString('utf8');
    if (header.slice(0, 2) === '54') {
      if (amount !== null || !/^\d{1,7}(?:\.\d{1,2})?$/.test(value)) throw new Error('Valor no código Pix inválido.');
      const [whole, fraction = ''] = value.split('.');
      amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
      if (amount < 1) throw new Error('Valor no código Pix inválido.');
    }
    offset += 4 + length;
  }
  return amount;
}

function scheduleConfiguration(current, settings, now = Date.now()) {
  if (!current) {
    return { versions: [{ ...settings, firstDueAt: occurrence(settings.weekday, now, true) }] };
  }
  const versions = current.versions.map((version) => ({ ...version }));
  const last = versions[versions.length - 1];
  if (['weekday', 'qrCodeSrc', 'copyPasteCode', 'amountCents'].every((key) => last[key] === settings[key])) {
    return { versions };
  }
  if (versions.length === 1 && now < last.firstDueAt) {
    versions[0] = {
      ...settings,
      firstDueAt: settings.weekday === last.weekday ? last.firstDueAt : occurrence(settings.weekday, now, true)
    };
  } else {
    const pending = last.cutoverAt !== undefined && now < last.firstDueAt ? versions.pop() : null;
    const active = versions[versions.length - 1];
    const cutoverAt = pending ? pending.cutoverAt : occurrence(active.weekday, now, true);
    versions.push({
      ...settings,
      cutoverAt,
      firstDueAt: occurrence(settings.weekday, Math.max(cutoverAt - 1, now), true)
    });
  }
  return { versions };
}

function status(config, records, now = Date.now()) {
  if (!config) return { configured: false, blocked: false, serverNow: now };
  if (Array.isArray(config.versions)) {
    const versions = config.versions;
    if (!versions.length) throw new Error('Configuração de recompromisso inválida.');
    let index = 0;
    while (index + 1 < versions.length && now >= versions[index + 1].firstDueAt) index++;
    const active = versions[index];
    const pending = versions[index + 1];
    const at = pending && now >= pending.cutoverAt ? pending.cutoverAt - 1 : now;
    const result = status(active, records, at);
    result.serverNow = now;
    if (pending && result.nextDueAt >= pending.cutoverAt) {
      result.nextDueAt = pending.firstDueAt;
      result.nextWeekday = pending.weekday;
    }
    return result;
  }
  const latest = occurrence(config.weekday, now, false);
  const currentCycle = latest >= config.firstDueAt ? latest : null;
  const entries = Array.isArray(records) ? records : [];
  const paid = currentCycle !== null && entries.some((entry) => entry.cycle === currentCycle && entry.status === 'aprovado');
  const request = currentCycle === null ? null : [...entries].reverse().find((entry) => entry.cycle === currentCycle) || null;
  return {
    configured: true, blocked: currentCycle !== null && !paid, paid,
    currentCycle, nextDueAt: currentCycle === null ? config.firstDueAt : occurrence(config.weekday, now, true),
    weekday: config.weekday, nextWeekday: config.weekday, amountCents: config.amountCents,
    qrCodeSrc: config.qrCodeSrc, copyPasteCode: config.copyPasteCode,
    requestStatus: request ? request.status : null, serverNow: now
  };
}

module.exports = { occurrence, pixAmountCents, scheduleConfiguration, status };
