import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import LoginFlow from './LoginFlow.js';
import LoginPrompt from './LoginPrompt.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { createLoginTransport } from './loginTransport.js';
import { loginCopy, loginText } from './login-text.js';

// The swap-key dialog of the device-page "账号和钥匙" block: one click starts a
// keyOnly login on THIS device's backend (no workspace, no window — the backend's
// key-only capability swaps the credential without touching any window).
// The borrowed LoginFlow drives prompts/progress/cancel/409 as-is; this dialog
// only rewrites what she reads (first secret question, the three choices by
// option id) and never shows the key. A quoted message without any CJK is the
// backend's English "Enter …" — swapped for our own words, in this dialog only.
const hasCjk = value => /[\u2e80-\u9fff]/.test(value || '');
const swapOptionLabels = { retry: () => loginCopy.swapRetry, store: () => loginCopy.swapStore, cancel: () => loginCopy.swapCancel };

function rewrittenPrompt(prompt) {
  if (!prompt) return prompt;
  if (prompt.type === 'secret' && !hasCjk(prompt.message)) return { ...prompt, message: loginCopy.pasteNewKey };
  if (prompt.type === 'select') return {
    ...prompt,
    options: (prompt.options || []).map(option => ({ ...option, label: swapOptionLabels[option.id]?.() ?? option.label })),
  };
  return prompt;
}

export default function DeviceKeyDialog({ client, deviceName, row, onClose, onSwapped, transport: givenTransport }) {
  const cancel = useRef(null);
  const [done, setDone] = useState(false);
  const [storedUnchecked, setStoredUnchecked] = useState(false);
  const [flow] = useState(() => {
    const base = givenTransport || createLoginTransport(client);
    let lastStartError = null;
    const transport = { ...base, start: async body => { try { return await base.start(body); } catch (error) { lastStartError = error; throw error; } } };
    const created = new LoginFlow({ client, transport, workspaces: [], onCompleted: () => { setDone(true); onSwapped?.(); }, onRemoved: () => onClose(), onClosed: () => onClose() });
    created.startError = () => lastStartError;
    return created;
  });
  const [state, setState] = useState(flow.snapshot());
  useEffect(() => {
    const unsubscribe = flow.subscribe(() => setState(flow.snapshot()));
    flow.connect().then(() => flow.run({ provider: row.id, authType: 'api_key', keyOnly: true }));
    return () => { flow.dispose(); };
  }, [flow, row.id]);
  const respond = async (promptId, value) => {
    if (state.prompt?.type === 'select' && value === 'store') setStoredUnchecked(true);
    return flow.respond(promptId, value);
  };
  const requestClose = async () => { if (done || await flow.cancel(true)) onClose(); };
  const prompt = rewrittenPrompt(state.prompt);
  const testing = !prompt && state.notice?.type === 'progress' && state.busy;
  const startRefused = state.error === loginCopy.failed && flow.startError?.()?.status === 400;
  return <Dialog className="device-key-dialog" title={<>{loginCopy.swapTitle} · {deviceName}</>} titleId="device-key-title" initialFocusRef={cancel} onCloseRequest={requestClose} actions={done ? <Button ref={cancel} autoFocus variant="primary" onClick={onClose}>好</Button> : <Button ref={cancel} disabled={state.cancelling} onClick={requestClose}>{loginCopy.swapDismiss}</Button>}>
    {done ? <>
      <h3>{loginCopy.swapDone}</h3>
      <p>{storedUnchecked ? loginCopy.swapStoredUnchecked : loginCopy.swapPassed}</p>
      <p>{row.windows > 0 ? loginCopy.swapDoneWindows(deviceName, row.name, row.windows) : loginCopy.swapDoneNoWindows}</p>
    </> : <>
      <p>{loginCopy.swapIntro(row.name)}</p>
      <p className="ui-dialog-description">{loginCopy.swapDeviceNote(deviceName)}</p>
      {row.credential === 'environment' && <p className="ui-dialog-description">{loginCopy.swapEnvNote}</p>}
      <p className="ui-dialog-description">{loginCopy.swapStoreNote}</p>
      {state.conflictId ? <ErrorState>{loginCopy.conflict} <Button variant="secondary" disabled={state.cancelling} onClick={() => flow.cancelConflict()}>{loginCopy.cancelOther}</Button></ErrorState>
        : state.disconnected && state.busy ? <p role="status">{loginCopy.disconnected}</p>
        : testing ? <>
          <p role="status">{loginText(state.notice.message)}{loginCopy.testingSuffix}</p>
          <p className="ui-dialog-description">{loginCopy.oldKeyAlive}</p>
        </>
        : prompt && <LoginPrompt key={prompt.id} prompt={prompt} onRespond={respond} disabled={state.cancelling} />}
      {state.error && !state.conflictId && <ErrorState>{startRefused ? loginCopy.swapNotAllowed : state.error}</ErrorState>}
    </>}
  </Dialog>;
}
