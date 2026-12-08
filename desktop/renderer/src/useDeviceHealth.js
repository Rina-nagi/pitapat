import { useEffect, useState } from 'react';
import { createHealthMonitor } from './deviceHealth.js';

const monitors = new WeakMap();
export default function useDeviceHealth(client, active) {
  const [state, setState] = useState(() => ({ device: client.device(), health: null, clock: null, error: '', revision: client.revision() }));
  useEffect(() => {
    let entry = monitors.get(client);
    if (!entry) {
      entry = { monitor: createHealthMonitor(client), readers: new Set(), active: new Set() };
      monitors.set(client, entry); entry.monitor.start();
    }
    entry.readers.add(setState);
    if (active) entry.active.add(setState);
    const unsubscribe = entry.monitor.subscribe(setState);
    entry.monitor.setActive(entry.active.size > 0); setState(entry.monitor.snapshot());
    return () => {
      unsubscribe(); entry.readers.delete(setState); entry.active.delete(setState);
      if (entry.readers.size) entry.monitor.setActive(entry.active.size > 0);
      else { entry.monitor.dispose(); monitors.delete(client); }
    };
  }, [client, active]);
  return state;
}
