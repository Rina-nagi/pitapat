export const attachment = (client, id, group, file) => client.api(`${group ? '/api/group' : `/api/agent/${encodeURIComponent(id)}`}/attachment?path=${encodeURIComponent(file)}`);
export const query = (client, cursor) => client.api(`/api/meetings${cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`);
