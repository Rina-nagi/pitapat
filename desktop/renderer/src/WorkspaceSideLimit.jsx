import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import { boardApiErrorMessage } from './board/board-api-error.js';
import { useSubmitEach } from './useSubmit.js';
import './settings-page.css';

export default function WorkspaceSideLimit({ workspace, client, sideWindowWorkspaces, refreshSideWindows, disabled, onSavingChange }) {
  const [row, setRow] = useState(null), [error, setError] = useState('');
  const confirmed = useRef(null), mounted = useRef(false), { isPending, run } = useSubmitEach();
  useEffect(() => {
    mounted.current = true;
    refreshSideWindows?.();
    return () => { mounted.current = false; };
  }, [refreshSideWindows]);
  useEffect(() => {
    const next = Array.isArray(sideWindowWorkspaces) ? sideWindowWorkspaces.find(item => item.workspace === workspace.id) : null;
    if (confirmed.current && next?.limit !== confirmed.current.limit) return;
    confirmed.current = null;
    setRow(next);
  }, [sideWindowWorkspaces, workspace.id]);
  const change = async delta => {
    if (disabled || isPending('side-limit') || !Number.isSafeInteger(row?.limit) || row.limit + delta < 0 || !onSavingChange(true)) return;
    try {
      await run('side-limit', () => {
        setError('');
        return client.api(`/api/workspaces/${encodeURIComponent(workspace.id)}/side-limit`, { method: 'PUT', body: { limit: row.limit + delta } });
      }, { onSuccess: result => { confirmed.current = result; setRow(result); }, onError: failure => setError(boardApiErrorMessage(failure, '保存失败')) });
      if (mounted.current) await refreshSideWindows?.();
    } finally { onSavingChange(false); }
  };
  const name = workspace.displayName || workspace.id;
  return <section className="workspace-side-limit">
    <h3>副窗上限</h3>
    <p className="settings-note">主窗不计入。满了以后排队，不挤掉当前副窗。</p>
    {row === null ? <ErrorState>副窗上限读不到。</ErrorState> : !row ? <p className="settings-note">这个工作区不开副窗</p> : <div className="workspace-side-limit-actions"><span>当前 {row.awake} / {row.limit}</span><Button size="compact" aria-label={`减少 ${name} 副窗上限`} disabled={disabled || row.limit <= 0} onClick={() => change(-1)}>−</Button><Button size="compact" aria-label={`增加 ${name} 副窗上限`} disabled={disabled} onClick={() => change(1)}>＋</Button></div>}
    {error && <ErrorState>{error}</ErrorState>}
  </section>;
}
