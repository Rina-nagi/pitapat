import { createScopedRendererRead } from './scopedRendererRead.js';

export const claudeHookRunner = 'claude';

const route = workspaceId => `/api/workspaces/${encodeURIComponent(workspaceId)}/hooks`;

export function createWorkspaceHooksReader(client, workspaceId) {
  return createScopedRendererRead(client, workspaceId, (step, signal) => step(() => client.api(route(workspaceId), { cache: 'no-store', signal })));
}

export function createClaudeHookPreviewReader(client, workspaceId) {
  return createScopedRendererRead(client, workspaceId, (step, signal) => step(() => client.api(`${route(workspaceId)}/${claudeHookRunner}`, { cache: 'no-store', signal })));
}

export function moveClaudeHooks(client, workspaceId, fingerprint) {
  return client.api(`${route(workspaceId)}/${claudeHookRunner}/move`, { method: 'POST', body: { fingerprint } });
}

export function claudeHookCount(preview) {
  return preview ? preview.movable.length + preview.staying.length + preview.already.length : 0;
}

export function claudeHookSources(...lists) {
  return [...new Set(lists.flat().map(item => item.source))];
}
