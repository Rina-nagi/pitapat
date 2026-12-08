import React, { useRef } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import { backendInterruptionEntries } from './backendInterruption.js';

export default function RestartBackendDialog({ name, agents, onConfirm, onClose }) {
  const cancel = useRef(null);
  const busy = backendInterruptionEntries(agents);
  return <Dialog className="device-restart-dialog" title={<>重启 {name} 的后台？</>} titleId="backend-restart-title" aria-describedby="backend-restart-description" initialFocusRef={cancel} onCloseRequest={onClose} actions={<><Button ref={cancel} autoFocus onClick={onClose}>取消</Button><Button variant="primary" onClick={onConfirm}>确认重启</Button></>}>
    <p id="backend-restart-description">重启后台会打断那台上所有正在干活的小机</p>
    {busy.length > 0 && <ul aria-label="正在干活的小机">{busy.map(([id, agent]) => <li key={id}>{agent.displayName || id}</li>)}</ul>}
  </Dialog>;
}
