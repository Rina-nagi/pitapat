import React from 'react';
import { PhoneIcon } from '@phosphor-icons/react/dist/csr/Phone';
import Button from './Button.jsx';
import { callState, useCallDuration } from './callStatus.js';
import useCallSummary from './useCallSummary.js';
import './call-live-card.css';

export default function CallLiveCard({ bridge, deviceId, windowId, onNotice }) {
  const call = useCallSummary(bridge);
  const mine = Boolean(call) && call.deviceId === deviceId && call.agentId === windowId;
  const time = useCallDuration(mine ? call.startedAt : null, call?.phase);
  if (!mine) return null;
  const { text, tone } = callState(call.phase);
  const show = async () => {
    const reply = await bridge.showCall();
    if (!reply?.ok) onNotice(reply?.error?.message || '回不到通话窗口，请重试。');
  };
  return <section className="call-live-card" data-tone={tone} aria-label={`和${call.name}通话`}>
    <span className="call-live-card-icon"><PhoneIcon size={18} weight="fill" aria-hidden="true" /></span>
    <span className="call-live-card-text"><b>{tone === 'bad' ? text : '通话中'}</b>{tone !== 'bad' && <small>{time ? `${text} · ${time}` : text}</small>}</span>
    <Button variant="primary" size="compact" onClick={show}>回到通话</Button>
  </section>;
}
