import React from 'react';
import { PhoneIcon } from '@phosphor-icons/react/dist/csr/Phone';
import IconButton from './IconButton.jsx';
import Tooltip from './Tooltip.jsx';
import useCallSummary from './useCallSummary.js';
import { useSubmit } from './useSubmit.js';

export default function CallButton({ bridge, deviceId, agent, windowId, name, onNotice }) {
  const call = useCallSummary(bridge);
  const submit = useSubmit();
  if (agent?.canCall !== true || typeof bridge?.startCall !== 'function') return null;
  const elsewhere = call && (call.deviceId !== deviceId || call.agentId !== windowId);
  const label = elsewhere ? `正在和「${call.name}」通话，点一下回到那通` : '打电话';
  const start = () => submit.run(async () => {
    const reply = await bridge.startCall({ deviceId, agentId: windowId, name });
    if (!reply?.ok) onNotice(reply?.error?.message || '通话没有打开，请重试。');
  });
  return <Tooltip><IconButton aria-label={label} disabled={submit.pending} onClick={start}><PhoneIcon size={16} weight="light" /></IconButton></Tooltip>;
}
