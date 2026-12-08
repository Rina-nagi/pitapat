import React, { useRef } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import './confirm-dialog.css';

export default function ConfirmDialog({ confirmLabel, confirmDisabled, cancelDisabled, onConfirm, onCloseRequest, children, className = '', ...props }) {
  const cancel = useRef(null);
  return <Dialog {...props} className={`ui-confirm-dialog ${className}`} initialFocusRef={cancel} onCloseRequest={onCloseRequest} actions={<><Button ref={cancel} disabled={cancelDisabled} onClick={onCloseRequest}>取消</Button><Button variant="danger" disabled={confirmDisabled} onClick={onConfirm}>{confirmLabel}</Button></>}>
    {children}
  </Dialog>;
}
