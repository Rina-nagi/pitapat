import { createScopedRendererRead as createPickerRead } from './scopedRendererRead.js';
import { addressKey, deviceFileRoot } from './fileAddress.js';
import { readAddress } from './fileAddressReader.js';

export function createWakeLocationsReader(client, workspaceId) {
  return createPickerRead(client, workspaceId, async (step, signal) => {
    const { workspaces } = await step(() => client.api('/api/workspaces', { signal }));
    const selected = workspaces.find(item => item.id === workspaceId);
    const address = { ...deviceFileRoot(client.deviceId), ...(selected ? { location: { id: `workspace:${selected.id}`, name: selected.displayName || selected.id } } : {}) };
    return { workspaces, address };
  });
}

export function createWakeDirectoryReader(client, address) {
  return createPickerRead(client, addressKey(address), async (step, signal) => {
    const { directory } = await step(() => readAddress(address, client.fileService, client.projectService, { signal }));
    return directory;
  });
}
