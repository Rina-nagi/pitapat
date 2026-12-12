import React, { useEffect, useState } from 'react';
import CallSession from '../src/call/CallSession.jsx';
import { createCallSource } from '../src/call/callSource.js';
import { startCapture } from '../src/call/callCapture.js';
import { mobileCallHost } from './mobileCallHost.js';
import './mobile-call.css';

function useAwayAndBack(source) {
  useEffect(() => {
    const changed = () => (document.visibilityState === 'hidden' ? source.stepAway() : source.comeBack());
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, [source]);
}

export default function MobileCall({ call, update, end }) {
  const [host] = useState(() => mobileCallHost({ update, end }));
  const [source] = useState(() => createCallSource({ client: call.client, agentId: call.info.agentId, host, capture: startCapture, playback: call.playback }));
  useEffect(() => {
    void source.start();
    return () => source.close();
  }, [source]);
  useAwayAndBack(source);
  return <div className="mobile-call" hidden={!call.shown}>
    <CallSession layout="page" host={host} source={source} info={call.info} client={call.client} />
  </div>;
}
