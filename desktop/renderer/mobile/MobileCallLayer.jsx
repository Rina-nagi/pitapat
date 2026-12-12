import React, { createContext, useContext, useState } from 'react';
import { createPlayback } from '../src/call/callPlayback.js';
import MobileCall from './MobileCall.jsx';
import MobileCallPill from './MobileCallPill.jsx';

const Calls = createContext(null);
export const useMobileCalls = () => useContext(Calls);

export function MobileCallDock() {
  return <div className="mobile-call-dock">{useMobileCalls()?.pill}</div>;
}

const canRecord = () => typeof globalThis.navigator?.mediaDevices?.getUserMedia === 'function';
const sameLine = (call, caller) => call.info.deviceId === caller.deviceId && call.info.agentId === caller.agentId;
const ended = call => call.summary?.controls.ended === true;

let opened = 0;

export default function MobileCallLayer({ children }) {
  const [call, setCall] = useState(null);
  const update = key => change => setCall(current => current?.key === key ? { ...current, ...change } : current);
  const end = key => () => setCall(current => current?.key === key ? null : current);
  const calls = {
    pill: call && !call.shown && call.summary && <MobileCallPill summary={call.summary} avatar={call.avatar} name={call.info.name} onOpen={() => update(call.key)({ shown: true })} />,
    dialable: caller => caller.agent?.canCall === true && canRecord() && (!call || ended(call) || sameLine(call, caller)),
    dial(caller) {
      if (call && sameLine(call, caller) && !ended(call)) { update(call.key)({ shown: true }); return; }
      // iPhone 只认点按当拍建起来的放声，所以在这一下里建好、唤醒。
      const playback = createPlayback();
      playback.prime();
      const { client, deviceId, agentId, name } = caller;
      setCall({ key: ++opened, client, info: { deviceId, agentId, name }, playback, shown: true, summary: null, avatar: null });
    },
  };
  return <Calls.Provider value={calls}>
    {children}
    {call && <MobileCall key={call.key} call={call} update={update(call.key)} end={end(call.key)} />}
  </Calls.Provider>;
}
