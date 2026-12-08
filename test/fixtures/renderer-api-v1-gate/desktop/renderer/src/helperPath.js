const order = id => `/api/orders/${encodeURIComponent(id)}`;
export const accept = (client, id) => client.api(`${order(id)}/accept`, { method: 'POST' });
export const tail = (client, id, route) => client.api(`${order(id)}${route}`);
export const shadowed = (client, order, id) => client.api(`${order(id)}/accept`);
