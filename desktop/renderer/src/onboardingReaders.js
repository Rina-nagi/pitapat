import { createScopedRendererRead as createReader } from './scopedRendererRead.js';
import { readDocs } from './workspaceDocs.js';
import { readWakeFiles } from './wakeFiles.js';

export function createOnboardingDocsReader(client, provider, account) {
  return createReader(client, JSON.stringify([provider, account]), async step => (await step(() => client.fileService.file('home', '.claude/CLAUDE.md'))).type === 'text');
}

export function createOnboardingReceiptReader(client, workspaceId, windowId) {
  return createReader(client, JSON.stringify([workspaceId, windowId]), async step => {
    const [docs, wakeItems] = await Promise.all([step(() => readDocs(client, workspaceId)), step(() => readWakeFiles(client, windowId))]);
    return { docs, wakeItems };
  });
}

export function createOnboardingModelReader(client, deviceId) {
  return createReader(client, deviceId, (step, signal) => step(() => client.api('/api/login/providers', { cache: 'no-store', signal })));
}

export function createOnboardingWorkspaceReader(client, deviceId) {
  return createReader(client, deviceId, (step, signal) => step(() => client.api('/api/workspaces', { cache: 'no-store', signal })));
}

export function createAddedDeviceReader(client, deviceId) {
  return createReader(client, deviceId, async (step, signal) => {
    const [workspaces, agents] = await Promise.all([
      step(() => client.api('/api/workspaces', { signal })), step(() => client.api('/api/agents/status', { signal })),
    ]);
    return { workspaces: workspaces.workspaces.length, windows: Object.keys(agents).length };
  });
}
