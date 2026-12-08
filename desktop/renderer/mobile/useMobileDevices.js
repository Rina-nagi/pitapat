import { useEffect, useRef, useState } from 'react';
import { createDeviceClient } from '../src/deviceClient.js';

export default function useMobileDevices(source, homeClient) {
  const [devices, setDevices] = useState(() => source.devices());
  const clients = useRef(new Map([['home', homeClient]]));
  const [states, setStates] = useState({});
  const report = useRef((id, crew) => setStates(current => ({ ...current, [id]: crew })));
  for (const device of devices) if (!clients.current.has(device.id)) clients.current.set(device.id, createDeviceClient(source, device.id));
  useEffect(() => {
    const refresh = () => setDevices(source.devices());
    const stop = source.subscribe(refresh); refresh();
    return () => { stop(); for (const [id, client] of clients.current) if (id !== 'home') client.dispose(); };
  }, [source]);
  useEffect(() => {
    const retained = new Set(devices.map(device => device.id));
    for (const [id, client] of clients.current) if (!retained.has(id)) { client.dispose(); clients.current.delete(id); }
    setStates(current => Object.keys(current).some(id => !retained.has(id)) ? Object.fromEntries(Object.entries(current).filter(([id]) => retained.has(id))) : current);
  }, [devices]);
  return { devices, clients: clients.current, states, report: report.current };
}
