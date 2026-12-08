export function askAuthorName(ask, recipients) {
  return ask.asker?.name || askerName(ask.asked_by, recipients);
}

const askTargets = ask => [ask.asker?.window, ask.asked_by, ask.reply?.to, ...(ask.reply?.cc || [])];
const sideRecipient = side => ({ id: side.id, name: side.displayName || side.id });

export function askWindowIds(asks, undelivered = {}) {
  const ids = [...(asks || []).flatMap(askTargets), ...Object.values(undelivered).flat()];
  return [...new Set(ids.filter(id => typeof id === 'string' && id))].sort();
}

export function askRecipients(ask, recipients, sides) {
  if (!Array.isArray(recipients)) return recipients;
  const listed = new Set(recipients.map(row => row.id)), added = [];
  const asker = ask.asker;
  if (asker?.window && asker.name && !listed.has(asker.window)) { added.push({ id: asker.window, name: asker.name }); listed.add(asker.window); }
  const targets = new Set(askTargets(ask));
  for (const side of sides || []) if (targets.has(side.id) && !listed.has(side.id)) { added.push(sideRecipient(side)); listed.add(side.id); }
  return added.length ? [...recipients, ...added] : recipients;
}

export function askReplyTarget(ask, recipients, sides) {
  const list = askRecipients(ask, recipients, sides);
  return [ask.asker?.window, ask.asked_by].find(id => list?.some(row => row.id === id)) || '';
}

export function askWindowName(ask, id, recipients, sides) {
  const list = askRecipients(ask, recipients, sides);
  const side = Array.isArray(list) && !list.some(row => row.id === id) && (sides || []).find(row => row.id === id);
  return askerName(id, side ? [...list, sideRecipient(side)] : list);
}

export function askerName(askedBy, recipients) {
  const raw = String(askedBy ?? '');
  if (!Array.isArray(recipients)) return raw;
  const hit = recipients.find((r) => r && r.id === askedBy);
  return hit ? String(hit.name ?? hit.id) : raw;
}
