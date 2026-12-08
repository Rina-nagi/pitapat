import React, { useEffect, useRef } from 'react';
import CloseButton from './CloseButton.jsx';
import { restoreOverlayFocus } from './useOverlayDismiss.js';
import './close-button.css';
import './dialog.css';

export default function Dialog({ title, titleId, closeLabel, closeDisabled, closeButtonRef, onCloseRequest, closeOnBackdrop, initialFocusRef, selectInitial, returnFocusRef, onSubmit, actions, children, className = '', preview = false, ...props }) {
  const dialog = useRef(null);
  useEffect(() => {
    if (preview) return;
    const node = dialog.current, opener = document.activeElement;
    node.showModal();
    const initial = initialFocusRef?.current || node.querySelector('input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), select:not(:disabled)');
    initial?.focus({ preventScroll: true });
    if (selectInitial) initial?.select();
    return () => {
      node.close();
      restoreOverlayFocus(returnFocusRef?.current || opener, document.body);
    };
  }, [preview]);
  const Content = onSubmit ? 'form' : 'div';
  return <dialog {...props} ref={dialog} open={preview || undefined} inert={preview || undefined} data-preview={preview || undefined} className={`ui-dialog ${className}`} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); onCloseRequest(); }} onClick={event => {
    if (!closeOnBackdrop || event.target !== event.currentTarget) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onCloseRequest();
  }}>
    <header className="ui-dialog-heading"><h2 id={titleId}>{title}</h2>{closeLabel && <CloseButton ref={closeButtonRef} type="button" iconSize={16} aria-label={closeLabel} disabled={closeDisabled} onClick={onCloseRequest} />}</header>
    <Content className="ui-dialog-content" onSubmit={onSubmit}><div className="ui-dialog-body">{children}</div>{actions && <footer className="ui-dialog-actions">{actions}</footer>}</Content>
  </dialog>;
}
