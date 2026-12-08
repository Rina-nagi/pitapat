export const encoded = (client, id) => client.api(`/api/agents/${encodeURIComponent(id)}/avatar`);
export const bare = (client, id, kind) => client.api(`/api/agent/${encodeURIComponent(id)}/${kind}`);
