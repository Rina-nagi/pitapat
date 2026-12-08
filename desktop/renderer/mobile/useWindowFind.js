import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createChatSearch } from '../src/chatSearchReader.js';
import { pausedWhileUnreachable, unreachableLanes } from './searchPaging.js';

const idle = { text: '', query: '', lanes: [], hits: [], ready: false, reading: false, loadingMore: false, end: true, total: null };
const quiet = () => () => {};
const resting = { key: null, open: false, at: 0, listed: false, wanted: null };

function useFindSearch(client, windowId) {
  const key = windowId ? client.key('find', windowId) : null;
  const box = useRef(null);
  if (key && box.current?.key !== key) box.current = { key, search: pausedWhileUnreachable(createChatSearch({ devices: () => [client.device()], clientOf: () => client, scope: { window: windowId } }), () => [client.device()]) };
  const search = key ? box.current.search : null;
  useEffect(() => search ? search.dispose : undefined, [search]);
  return [key, search, useSyncExternalStore(search?.subscribe ?? quiet, search?.snapshot ?? (() => idle))];
}

// 住在层外：转场垫底时对话会再挂一份。换了窗就算收起。
export default function useWindowFind(client, windowId, jumpTo) {
  const [key, search, state] = useFindSearch(client, windowId);
  const [stored, setStored] = useState(resting);
  const here = stored.key === key ? stored : { ...resting, key };
  const patch = next => setStored(current => ({ ...(current.key === key ? current : { ...resting, key }), ...next }));
  const go = index => { patch({ at: index, wanted: null }); jumpTo(state.hits[index]); };
  useEffect(() => { if (here.open && state.ready && state.hits.length) go(0); }, [state.query, state.ready]);
  useEffect(() => { if (here.wanted !== null && here.wanted < state.hits.length) go(here.wanted); }, [here.wanted, state.hits.length]);
  const failed = state.lanes.filter(lane => lane.status !== 'ok');
  return {
    open: here.open, state, at: here.at, listed: here.listed, failed, hasHit: state.hits.length > 0, paused: unreachableLanes(state, [client.device()]).length > 0,
    empty: state.ready && !state.hits.length && state.end && !failed.length,
    show: () => patch({ open: true }),
    close() { search?.search(''); patch(resting); },
    type(text) { patch({ at: 0, listed: false }); search?.search(text); },
    list: listed => patch({ listed }),
    pick(index) { patch({ listed: false }); go(index); },
    older() {
      if (here.at + 1 < state.hits.length) go(here.at + 1);
      else if (!state.end) { patch({ wanted: here.at + 1 }); search.more(); }
    },
    newer() { if (here.at > 0) go(here.at - 1); },
    more: () => search?.more(),
    retry: () => failed.forEach(lane => search.retry(lane.deviceId)),
  };
}
