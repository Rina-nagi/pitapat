export async function review(api, order) {
  const path = `/api/orders/${encodeURIComponent(order.id)}`;
  await api(`${path}/accept`, { method: 'POST' });
  return api(path);
}
export const shadow = path => `${path}/accept`;
