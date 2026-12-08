import { useEffect, useRef, useState } from 'react';
import { createGroupNamesStore, emptyGroupNames } from './groupNamesStore.js';

export default function useGroupNames(client, ready, visible) {
  const owner = useRef(null);
  const [view, setView] = useState(null);
  const revision = client.revision();
  useEffect(() => {
    const store = createGroupNamesStore(client);
    owner.current = { client, store };
    store.subscribe(value => setView({ ...value, client }));
    return () => { store.dispose(); owner.current = null; };
  }, [client]);
  useEffect(() => { owner.current.store.setContext(ready, visible); }, [client, ready, visible, revision]);
  const current = view?.client === client ? view : emptyGroupNames;
  const deviceOwner = () => {
    const target = owner.current;
    if (target?.client !== client) throw new Error('连接已改变，请重新读取群名。');
    return target.store;
  };
  return { ...current, refresh: async () => deviceOwner().refresh(), rename: async (group, name) => deviceOwner().rename(group, name) };
}
