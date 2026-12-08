import React, { useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { createLoginTransport } from './loginTransport.js';
import { loginCopy } from './login-text.js';
import { useSubmit } from './useSubmit.js';

const missingProvider = code => ['unknown_custom_provider', 'unknown_provider'].includes(code);

export function useProviderDelete(client, refreshKeys) {
  const [target, setTarget] = useState(null);
  const { pending: deleting, error, setError, run } = useSubmit({ errorText: failure => failure });
  const close = () => setTarget(current => current === target ? null : current);
  const remove = () => run(async () => {
    try { await createLoginTransport(client).deleteProvider(target.row.id); }
    catch (reason) {
      if (missingProvider(reason?.code)) return reason;
      throw { target, reason: reason ?? {} };
    }
    return null;
  }, { onSuccess: missing => {
    refreshKeys();
    if (missing) setError({ target, reason: missing });
    else close();
  } });
  return { target, open: row => setTarget({ row }), dialog: { deleting, reason: error?.target === target ? error.reason : null, onConfirm: remove, onClose: close } };
}

export default function DeviceProviderDeleteDialog({ row, onClose, onConfirm, onChangeBrain, deleting, reason }) {
  const cancel = useRef(null);
  const openWindow = id => { onClose(); onChangeBrain?.(id); };
  const blocked = reason?.code === 'provider_in_use';
  return <Dialog className="device-provider-delete-dialog" title={blocked ? loginCopy.deleteProviderBlocked(row.name) : loginCopy.deleteProviderTitle(row.name)} titleId="device-provider-delete-title" initialFocusRef={cancel} onCloseRequest={() => { if (!deleting) onClose(); }} actions={blocked ? <Button ref={cancel} onClick={onClose}>{loginCopy.deleteProviderDismiss}</Button> : <><Button ref={cancel} disabled={deleting} onClick={onClose}>取消</Button><Button variant="primary" disabled={deleting} onClick={onConfirm}>{deleting ? loginCopy.deleteProviderBusy : loginCopy.deleteProviderConfirm}</Button></>}>
    {blocked ? <>
      <p>{loginCopy.deleteProviderBlockedIntro}</p>
      <ul className="device-provider-blocked-list">{(reason.windows || []).map(window => <li key={window.id}><span>{window.name}</span><Button variant="secondary" onClick={() => openWindow(window.id)}>{loginCopy.deleteProviderChangeBrain}</Button></li>)}</ul>
      <p className="device-provider-delete-safe">{loginCopy.deleteProviderSafe}</p>
    </> : <>
      <p>{row.custom ? loginCopy.deleteProviderWarning : '删除后，这台设备会去掉已存钥匙；服务商预设仍会保留。'}</p>
      {reason && <ErrorState>{deleteErrorText(reason.code)}</ErrorState>}
    </>}
  </Dialog>;
}

function deleteErrorText(code) {
  if (missingProvider(code)) return loginCopy.deleteProviderMissing;
  return code === 'invalid_models_file' ? loginCopy.deleteProviderInvalidModels : loginCopy.deleteProviderFailed;
}
