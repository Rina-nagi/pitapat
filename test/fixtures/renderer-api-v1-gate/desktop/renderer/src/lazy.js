export const lazy = (client, id) => client.api(`/api/agent/${encodeURIComponent(id)}/shell/abort`, { method: 'POST' });
