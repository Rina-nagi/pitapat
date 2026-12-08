import { useLayoutEffect, useRef, useState } from 'react';
import { createMemoryWorkspaceSwitchReader, initialSwitches as initial, switchError } from './memoryWorkspaceSwitchReader.js';
import { memoryOffline } from './memoryEntryPresentation.js';
import { useSubmitEach } from './useSubmit.js';

export default function useMemoryWorkspaceSwitches({ client, workspaceId, section, connected }) {
  const [state, setState] = useState(initial);
  const [connectedAt, setConnectedAt] = useState(null);
  const switchReader = useRef(null);
  const route = workspaceId && `/api/workspaces/${encodeURIComponent(workspaceId)}/memory-switches`;
  const scope = [client, route, workspaceId, section, connected];
  const saves = useSubmitEach({ scope });
  useLayoutEffect(() => {
    setConnectedAt(null);
    setState(route && !connected ? { ...initial, error: memoryOffline } : initial);
    if (!route || !connected) return;
    const reader = createMemoryWorkspaceSwitchReader(client, workspaceId, section, route);
    switchReader.current = reader;
    reader.subscribe(setState); reader.subscribeExternal(setConnectedAt); reader.read();
    return () => { switchReader.current = null; reader.dispose(); };
  }, scope);

  const toggle = async (key, restored) => {
    const reader = switchReader.current;
    if (!reader || !state.values || reader.snapshot().values !== state.values) return;
    const next = !state.values[key];
    await saves.run('toggle', async ({ signal, current }) => {
      reader.update({ ...initial, values: state.values, saving: true });
      try {
        const values = await client.api(route, { method: 'PUT', body: { [key]: next }, signal });
        if (current()) reader.update({ ...initial, values, notice: next && values[key] ? restored : '' });
      } catch (error) {
        if (current()) reader.update({ ...initial, values: state.values, error: switchError(error) });
      }
    });
  };
  return { ...state, connectedAt, toggle, locked: () => saves.isPending('toggle') };
}
