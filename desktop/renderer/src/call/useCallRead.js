import { useEffect, useState } from 'react';
import { createRetainedSelection } from '../retainedSelection.js';

export default function useCallRead(client, agentId, read, onError) {
  const [value, setValue] = useState(null);
  useEffect(() => {
    if (!client) return undefined;
    const store = createRetainedSelection({ revision: () => agentId, project: state => state.data, cacheLimit: 0 });
    const stop = store.subscribe(setValue);
    store.select(agentId);
    store.run('read', async ({ readStep, commit }) => commit(await readStep(() => read(client, agentId))), { onError: error => onError?.(error) });
    return () => { stop(); store.dispose(); };
  }, [client, agentId, read, onError]);
  return value;
}
