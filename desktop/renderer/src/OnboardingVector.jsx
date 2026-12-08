import React, { useRef, useState } from 'react';
import Button from './Button.jsx';
import MemoryVectorSettings from './MemoryVectorSettings.jsx';

export default function OnboardingVector({ record, client, device, save, onReady }) {
  const [busy, setBusy] = useState(false), [configured, setConfigured] = useState(false);
  const lock = useRef(false);
  const changeBusy = value => { lock.current = value; setBusy(value); };
  const next = () => { if (lock.current) return; save({ ...record, step: 'guide', guide: 'receipt', tourStep: 1 }); onReady(); };
  return <section className="onboarding-vector"><h1>配向量 key</h1><MemoryVectorSettings id="onboarding-vector" client={client} connected={device.state === 'ready'} onBusy={changeBusy} onConfigured={setConfigured} /><p className="onboarding-note">现在也可以跳过，以后到记忆库的「向量 key」里配。</p><div className="onboarding-actions"><Button variant="primary" disabled={busy || !configured} onClick={next}>继续</Button><Button variant="ghost" disabled={busy} onClick={next}>暂时跳过</Button></div></section>;
}
