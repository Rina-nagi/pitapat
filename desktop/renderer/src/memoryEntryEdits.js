import { readMemoryPage } from './memoryAddress.js';

function withCounts(data, { total, reviewCount, matched }) {
  return { ...data, page: { ...data.page, total, reviewCount, matched } };
}

export async function refreshMemoryCounts(client, workspaceId, search, signal, edit) {
  const page = await readMemoryPage(client, workspaceId, { ...search, limit: 1 }, signal);
  if (signal.aborted) return;
  if (!Object.hasOwn(page, 'total')) throw new Error('读不到记忆条目计数');
  const update = data => withCounts(data, page);
  edit(update, update);
}

export function editMemoryEntries(edit, { before, after, reviewOnly, targets = [] }) {
  const removeMatch = !after || (reviewOnly && after.status !== 'review');
  const withoutLink = entry => entry.links?.some(link => link.to === before.id)
    ? { ...entry, links: entry.links.filter(link => link.to !== before.id) } : entry;
  const adjustRows = rows => {
    const known = new Set(rows.map(row => row.entry.id));
    const related = targets.filter(entry => !known.has(entry.id) && after?.links?.some(link => link.to === entry.id));
    return [...rows.filter(row => row.entry.id !== before.id || (after && (!row.matched || !removeMatch)))
      .map(row => row.entry.id === before.id ? { ...row, entry: after }
        : !after ? { ...row, entry: withoutLink(row.entry) } : row), ...related.map(entry => ({ entry, matched: false }))];
  };
  edit(data => {
    const next = { ...data, rows: adjustRows(data.rows) };
    const { legacy, total, reviewCount } = data.page;
    if (!legacy) return next;
    const remaining = total - Number(!after);
    return withCounts(next, { total: remaining, matched: remaining,
      reviewCount: reviewCount + Number(after?.status === 'review') - Number(before.status === 'review') });
  }, (late, current) => withCounts({ ...late, rows: adjustRows(late.rows) }, current.page));
}
