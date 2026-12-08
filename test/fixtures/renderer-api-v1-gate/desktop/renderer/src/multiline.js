export const multi = (api, id, group) => api(`${group
  ? '/api/group/attachment'
  : `/api/agent/${encodeURIComponent(id)}/attachment`}`);
