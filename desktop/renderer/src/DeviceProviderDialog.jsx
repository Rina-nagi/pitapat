import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import LoginFlow from './LoginFlow.js';
import LoginApiSettings from './LoginApiSettings.jsx';
import { createLoginTransport } from './loginTransport.js';
import { loginCopy } from './login-text.js';

export default function DeviceProviderDialog({ client, deviceName, row, onClose, onSaved, transport: givenTransport }) {
  const closeButton = useRef(null);
  const [flow] = useState(() => new LoginFlow({
    client,
    transport: givenTransport || createLoginTransport(client),
    workspaces: [],
    onRemoved: onClose,
    onClosed: onClose,
  }));
  const [state, setState] = useState(flow.snapshot());
  useEffect(() => {
    const unsubscribe = flow.subscribe(() => setState(flow.snapshot()));
    flow.connect().then(() => flow.api.openProvider(row.id, 'edit'));
    return () => { unsubscribe(); flow.dispose(); };
  }, [flow, row.id]);
  useEffect(() => {
    if (state.step !== 3 || state.provider !== row.id) return;
    onSaved?.();
    onClose();
  }, [state.step, state.provider, row.id, onSaved, onClose]);
  const requestClose = async () => { if (await flow.cancel(true)) onClose(); };
  return <Dialog className="device-provider-dialog" title={loginCopy.editProviderTitle(row.name)} titleId="device-provider-title" closeLabel="关闭改设置" closeButtonRef={closeButton} initialFocusRef={closeButton} onCloseRequest={requestClose}>
    <p className="ui-dialog-description">存在{deviceName}上；留空 key 不会改已存的那把。</p>
    {state.error && <ErrorState>{state.error}</ErrorState>}
    {state.loading && !state.apiDraft ? <LoadingState>正在读取 API 设置…</LoadingState> : <LoginApiSettings draft={state.apiDraft} models={state.apiModels} errors={state.apiErrors} probeError={state.apiProbeError} probing={state.apiProbing} saving={state.apiSaving} busy={state.busy} disconnected={state.disconnected || state.cancelling} prompt={state.prompt} notice={state.notice} saveLabel="保存修改" savingLabel="正在保存…" onSet={(field, value) => flow.api.set(field, value)} onProbe={key => flow.api.probe(key)} onSave={key => flow.api.save(key)} onRespond={(id, value) => flow.respond(id, value)} />}
  </Dialog>;
}
