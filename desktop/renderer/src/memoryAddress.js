export const workspaceMemory = workspaceId => `/api/workspaces/${encodeURIComponent(workspaceId)}/memory`;

function readMemoryList(client, workspaceId, query, signal) {
  return client.api(`${workspaceMemory(workspaceId)}${query ? `?${query}` : ''}`, { cache: 'no-store', signal });
}

export function readMemoryPage(client, workspaceId, { q, reviewOnly, cursor, limit }, signal) {
  const query = [q ? `q=${encodeURIComponent(q)}` : '', reviewOnly ? 'status=review' : '',
    cursor != null ? `cursor=${encodeURIComponent(cursor)}` : '', limit ? `limit=${limit}` : ''].filter(Boolean).join('&');
  return readMemoryList(client, workspaceId, query, signal);
}

export function readMemoryIds(client, workspaceId, ids, signal) {
  return readMemoryList(client, workspaceId, `ids=${encodeURIComponent(ids)}`, signal);
}

export function normalizeMemoryPage(response) {
  if (Object.hasOwn(response, 'total')) return { ...response, legacy: false };
  const total = response.entries.length;
  return { ...response, related: [], nextCursor: null, total, matched: total, legacy: true,
    reviewCount: response.entries.filter(entry => entry.status === 'review').length };
}
