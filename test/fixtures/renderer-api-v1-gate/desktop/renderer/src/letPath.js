export function letPath(api, id) {
  let path = `/api/orders/${encodeURIComponent(id)}`;
  return api(`${path}/transition`, { method: 'POST' });
}
