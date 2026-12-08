import { createDeviceReadSelection } from './deviceReadSelection.js';
import { addressKey } from './fileAddress.js';
import { fileError } from './fileErrors.js';
import { readAddress } from './fileAddressReader.js';
import { selectedDocError } from './workspaceDocs.js';

export function createWorkspaceDocPickerReader(client, address, connected) {
  const files = client?.fileService;
  const directory = createDeviceReadSelection(client || {}, { initial: { error: '', loading: true }, project: ({ data, error, loading }) => ({ data, error, loading }) });
  const file = createDeviceReadSelection(client || {}, { initial: { error: '' }, project: ({ data, error, readKind }) => ({ data, error, reading: readKind === 'copy' }) });
  directory.select(addressKey(address));
  return {
    subscribeDirectory: directory.subscribe, subscribeFile: file.subscribe,
    browse() {
      return directory.run('directory', async ({ readStep, commit }) => {
        if (!connected || !files) throw Error('Disconnected');
        const result = await readStep(() => readAddress(address, files, client.projectService));
        commit(result, { loading: false });
      }, { failure: error => ({ error: fileError(error), loading: false }) });
    },
    copy(selected) {
      if (file.snapshot().reading) return;
      const path = [address.path, selected.name].filter(Boolean).join('/');
      file.select(path, { reset: true, patch: { error: '' } });
      return file.run('copy', async ({ readStep, commit, publish }) => {
        const result = await readStep(() => files.file(address.location.id, path));
        const error = selectedDocError(result);
        if (error) publish({ error });
        else commit({ content: result.content, name: selected.name });
      }, { failure: error => ({ error: fileError(error) }) });
    },
    dispose() { directory.dispose(); file.dispose(); },
  };
}
