import React, { useLayoutEffect, useRef } from 'react';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { projectDate } from './fileFormat.js';
import { useSubmit } from './useSubmit.js';
import './document.css';

export default function DocumentConfirmation({ document, disabled, onConfirm, onRefresh }) {
  const { pending, error, setError, run } = useSubmit();
  const generation = useRef(0);
  useLayoutEffect(() => { setError(''); return () => { generation.current++; }; }, [document.name, document.contentHash]);
  const state = document.confirmation?.state || 'unconfirmed';
  const confirm = () => {
    if (disabled || !onConfirm || state === 'current') return;
    const started = generation.current;
    return run(async () => {
      try { await onConfirm(document.name, document.contentHash); }
      catch (error) { return error; }
    }, { onSuccess: failure => {
      if (started !== generation.current) return;
      if (failure) setError(failure.message);
      if (!failure || failure.status === 409) onRefresh();
    } });
  };
  return <div className={`document-confirmation ${state}`} aria-label="文档确认状态">
    <span>{state === 'current' ? `已确认 · ${projectDate(document.confirmation.confirmedAt)}` : state === 'changed' ? '改过了，需要重新确认' : '这一版还没确认'}</span>
    {state !== 'current' && <Button variant="secondary" size="compact" className="document-confirm" onClick={confirm} disabled={disabled || pending || !onConfirm || !document.contentHash}>{pending ? '确认中…' : '确认这一版'}</Button>}
    {error && <ErrorState>{error}</ErrorState>}
  </div>;
}
