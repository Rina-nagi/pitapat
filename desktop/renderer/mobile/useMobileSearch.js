import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createChatSearch } from '../src/chatSearchReader.js';
import { pausedWhileUnreachable } from './searchPaging.js';

// 切后台时设备源把每台标成掉线、回前台再标好：这不算设备变了，结果和翻到的页留着。
// 只有设备增删才整个重搜；没搜到的那台（掉线、读挂了）等它连回来、连接换代以后补读那一台。
function useLaneRecovery(search, state, network) {
  const tried = useRef(new Set());
  useEffect(() => {
    if (!state.ready || state.reading || state.loadingMore || globalThis.document?.visibilityState === 'hidden') return;
    const lane = state.lanes.find(lane => {
      if (lane.status !== 'offline' && lane.status !== 'failed') return false;
      const device = network.devices.find(device => device.id === lane.deviceId);
      return device?.state === 'ready' && !tried.current.has(`${state.query}|${lane.deviceId}|${network.clients.get(lane.deviceId)?.revision()}`);
    });
    if (!lane) return;
    tried.current.add(`${state.query}|${lane.deviceId}|${network.clients.get(lane.deviceId)?.revision()}`);
    search.retry(lane.deviceId);
  }, [state, network.devices]);
}

export default function useMobileSearch(source, network) {
  const devices = useRef(network.devices);
  devices.current = network.devices;
  const [search] = useState(() => pausedWhileUnreachable(createChatSearch({ devices: () => devices.current, clientOf: id => network.clients.get(id) }), () => devices.current));
  useEffect(() => search.dispose, [search]);
  const state = useSyncExternalStore(search.subscribe, search.snapshot);
  const [open, setOpen] = useState(false);
  const memory = useRef({ scope: '', expanded: false, tops: new Map() });
  const ids = network.devices.map(device => device.id).join('\n');
  useEffect(() => { search.devicesChanged(); }, [ids]);
  useLaneRecovery(search, state, network);
  const retry = id => {
    if (network.devices.find(device => device.id === id)?.state === 'ready') search.retry(id);
    else source.retry(id);
  };
  const close = () => { setOpen(false); search.search(''); memory.current = { scope: '', expanded: false, tops: new Map() }; };
  return { search, state, memory, open, show: () => setOpen(true), close, retry };
}
