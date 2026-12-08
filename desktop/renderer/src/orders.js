export const emptyOrders = { items: [], listSequence: 0, itemSequences: {}, latest: {} };

export function applyOrderList(current, items, sequence) {
  if (sequence < current.listSequence) return current;
  const itemSequences = Object.fromEntries(
    Object.entries(current.itemSequences).filter(([, value]) => value > sequence),
  );
  const latest = { ...(current.latest || {}) };
  for (const item of items) {
    if (itemSequences[item.id] === undefined && latest[item.id]) latest[item.id] = item;
  }
  return {
    items: [
      ...items.filter(item => itemSequences[item.id] === undefined),
      ...current.items.filter(item => itemSequences[item.id] !== undefined),
    ],
    listSequence: sequence,
    itemSequences,
    latest,
  };
}

export function applyOrderRead(current, id, rows, sequence) {
  if (sequence < Math.max(current.listSequence, current.itemSequences[id] || 0)) return current;
  const row = rows.find(item => item.id === id);
  const items = row && row.status !== 'closed'
    ? [...current.items.filter(item => item.id !== id), row]
    : current.items.filter(item => item.id !== id);
  return {
    items,
    listSequence: current.listSequence,
    itemSequences: { ...current.itemSequences, [id]: sequence },
    latest: row ? { ...current.latest, [id]: row } : (current.latest || {}),
  };
}
