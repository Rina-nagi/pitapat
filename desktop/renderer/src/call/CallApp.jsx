import React, { useEffect, useMemo, useState } from 'react';
import { deviceSource } from '../deviceSource.js';
import { createDeviceClient } from '../deviceClient.js';
import { ErrorState } from '../StatusMessage.jsx';
import CallSession from './CallSession.jsx';

async function openCall(host) {
  const info = await host.info();
  try {
    await deviceSource.ready;
    return { info, client: createDeviceClient(deviceSource, info.deviceId), notice: null };
  } catch (error) {
    return { info, client: null, notice: `连不上这台电脑的后台：${error.message}` };
  }
}

export default function CallApp({ host, dial }) {
  const [opened, setOpened] = useState(null);
  const source = useMemo(() => opened?.client ? dial({ client: opened.client, info: opened.info, host }) : null, [opened, dial, host]);
  useEffect(() => {
    if (!source) return undefined;
    void source.start();
    return () => source.close();
  }, [source]);
  useEffect(() => {
    let live = true, client = null;
    openCall(host).then(value => {
      client = value.client;
      if (live) setOpened(value); else client?.dispose();
    }, error => { if (live) setOpened({ error: error.message }); });
    return () => { live = false; client?.dispose(); };
  }, [host]);
  if (!opened) return null;
  if (opened.error) return <ErrorState>{opened.error}</ErrorState>;
  return <CallSession host={host} source={source} info={opened.info} client={opened.client} initialNotice={opened.notice} />;
}
