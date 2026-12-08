import React, { useEffect, useMemo, useRef, useState } from 'react';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import { messageTime } from './timeText.js';
import { createRetainedSelection } from './retainedSelection.js';
import { readDeviceNameCache } from './mouseCopyStore.js';
import { useDocsSyncStatus } from './useDocsSyncConflict.js';
import './mouse-copy.css';

const EMPTY_ARRAY = [];

function decodeBase64Utf8(base64) {
  if (typeof base64 !== 'string') return null;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function docLabel(path) {
  if (path === 'AGENTS.md') return '工作手册（AGENTS.md）';
  if (path === 'SYSTEM.md') return '人格设定（SYSTEM.md）';
  return path;
}

function formatConflictTime(value) {
  if (!value) return '时间未知';
  return messageTime(value) || value;
}

function resolveOtherDeviceName(conflict, devices = []) {
  if (!conflict?.homeDevice) return '另一台设备';
  const cached = readDeviceNameCache()[conflict.homeDevice];
  if (cached) return cached;
  const matched = devices.find(device => device.id === conflict.homeDevice || device.name === conflict.homeDevice);
  return matched?.name || conflict.homeDevice;
}

function buildLineDiff(localText, homeText) {
  const left = localText === null ? [] : localText.replace(/\r\n/g, '\n').split('\n');
  const right = homeText === null ? [] : homeText.replace(/\r\n/g, '\n').split('\n');
  const count = Math.max(left.length, right.length);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const a = i < left.length ? left[i] : null;
    const b = i < right.length ? right[i] : null;
    rows.push({ line: i + 1, local: a, home: b, changed: a !== b });
  }
  return rows;
}

function DiffPane({ title, modifiedAt, text, rows, side }) {
  return <section className="docs-diff-pane">
    <header className="docs-diff-pane-header">
      <strong>{title}</strong>
      <span className="settings-note">{formatConflictTime(modifiedAt)}</span>
    </header>
    {text === null ? <p className="settings-note">此设备上已删除该文件。</p>
      : <div className="docs-diff-lines" role="region" aria-label={title}>
        {rows.map(row => <div key={row.line} className={`docs-diff-line${row.changed ? ' is-changed' : ''}`}>
          <span className="docs-diff-num">{row.line}</span>
          <code>{row[side] ?? ''}</code>
        </div>)}
      </div>}
  </section>;
}

export default function WorkspaceDocsConflict({ client, workspaceId, devices = EMPTY_ARRAY, conflicts: externalConflicts, disabled, onResolved }) {
  const managed = externalConflicts === undefined;
  const sync = useDocsSyncStatus(client, workspaceId, managed);
  const conflicts = managed ? sync.conflicts : externalConflicts;
  const [diffTarget, setDiffTarget] = useState(null);
  const [diffView, setDiffView] = useState({ detail: null, loading: false, error: '' });
  const [confirmState, setConfirmState] = useState(null);
  const [resolvedNotice, setResolvedNotice] = useState('');
  const diffStoreRef = useRef(null);
  const resolveSubmit = useSubmit({ errorText: err => err?.message || '解决冲突没有成功，请刷新后再试。' });
  const selfName = client?.device?.()?.name || '本机';

  useEffect(() => {
    const store = createRetainedSelection({
      revision: () => client?.revision?.() ?? 0,
      initial: { detail: null, error: '' },
      cacheLimit: 0,
      project: state => ({ detail: state.data, loading: state.readingSelection !== null, error: state.error || '' }),
    });
    diffStoreRef.current = store;
    const unsubscribe = store.subscribe(setDiffView);
    return () => {
      unsubscribe();
      diffStoreRef.current = null;
      store.dispose();
    };
  }, [client]);

  const openDiff = conflict => {
    setDiffTarget(conflict);
    const store = diffStoreRef.current;
    if (!store || !client?.api) return;
    store.select(conflict.path, { reset: true });
    void store.run('conflict-diff', async ({ signal, readStep, commit }) => {
      const data = await readStep(() => client.api(`/api/workspaces/${encodeURIComponent(workspaceId)}/docs-sync/conflict?${new URLSearchParams({ path: conflict.path })}`, { cache: 'no-store', signal }));
      commit({
        localText: data?.local?.content == null ? null : decodeBase64Utf8(data.local.content),
        homeText: data?.home?.content == null ? null : decodeBase64Utf8(data.home.content),
        localModifiedAt: data?.local?.modifiedAt || conflict.localModifiedAt,
        homeModifiedAt: data?.home?.modifiedAt || conflict.homeModifiedAt,
      }, { error: '' });
    }, {
      replace: true,
      onError: (error, { publish }) => publish({ error: error?.message || '读取这份文件的差异失败。' }),
    });
  };

  const diffRows = useMemo(() => {
    if (!diffView.detail) return [];
    return buildLineDiff(diffView.detail.localText, diffView.detail.homeText);
  }, [diffView.detail]);

  const handleConfirmResolve = async () => {
    if (!confirmState) return;
    const { conflict, keep } = confirmState;
    const outcome = await resolveSubmit.run(() => client.api(`/api/workspaces/${encodeURIComponent(workspaceId)}/docs-sync/resolve`, {
      method: 'POST',
      body: { path: conflict.path, keep },
    }));
    if (outcome.ok) {
      setConfirmState(null);
      if (diffTarget?.path === conflict.path) setDiffTarget(null);
      setResolvedNotice(`已处理「${docLabel(conflict.path)}」，同步已恢复。`);
      if (managed) await sync.refresh();
      await onResolved?.();
    }
  };

  if (!conflicts.length && !resolvedNotice) return null;

  const confirmOtherName = confirmState ? resolveOtherDeviceName(confirmState.conflict, devices) : '';
  const diffOtherName = diffTarget ? resolveOtherDeviceName(diffTarget, devices) : '';

  return <div className="docs-conflict-wrap">
    {resolvedNotice && !conflicts.length && <p className="docs-conflict-resolved" role="status">{resolvedNotice}</p>}
    {conflicts.map(conflict => {
      const otherName = resolveOtherDeviceName(conflict, devices);
      return <section key={conflict.path} className="docs-conflict-card" aria-label={`文档冲突：${conflict.path}`}>
        <strong>工作手册有冲突：两台设备上都做了修改。</strong>
        <p className="settings-note">{docLabel(conflict.path)}：不能只按修改时间判断。为避免覆盖，这份文件的同步已暂停。</p>
        <dl className="docs-conflict-times">
          <div><dt>{selfName}（本机）</dt><dd>{formatConflictTime(conflict.localModifiedAt)}</dd></div>
          <div><dt>{otherName}（另一台）</dt><dd>{formatConflictTime(conflict.homeModifiedAt)}</dd></div>
        </dl>
        <div className="docs-conflict-actions">
          <Button variant="ghost" disabled={disabled || resolveSubmit.pending} onClick={() => openDiff(conflict)}>查看差异</Button>
          <Button variant="danger" disabled={disabled || resolveSubmit.pending} onClick={() => { resolveSubmit.setError(null); setConfirmState({ conflict, keep: 'local' }); }}>保留本机版本</Button>
          <Button variant="danger" disabled={disabled || resolveSubmit.pending} onClick={() => { resolveSubmit.setError(null); setConfirmState({ conflict, keep: 'home' }); }}>保留另一台的版本</Button>
        </div>
      </section>;
    })}
    {resolveSubmit.error && !confirmState && <ErrorState>{resolveSubmit.error}</ErrorState>}

    {diffTarget && <Dialog className="docs-conflict-dialog" title={`查看差异：${docLabel(diffTarget.path)}`} titleId="docs-conflict-diff-title" closeLabel="关闭差异对比" onCloseRequest={() => setDiffTarget(null)} actions={<><Button onClick={() => setDiffTarget(null)}>稍后处理</Button><Button variant="danger" disabled={disabled || resolveSubmit.pending} onClick={() => { resolveSubmit.setError(null); setConfirmState({ conflict: diffTarget, keep: 'local' }); }}>保留本机版本</Button><Button variant="danger" disabled={disabled || resolveSubmit.pending} onClick={() => { resolveSubmit.setError(null); setConfirmState({ conflict: diffTarget, keep: 'home' }); }}>保留另一台的版本</Button></>}>
      {diffView.loading ? <LoadingState>正在读取两边文件内容…</LoadingState>
        : diffView.error ? <ErrorState>{diffView.error}</ErrorState>
        : diffView.detail && <div className="docs-diff-grid">
          <DiffPane title={`${selfName}（本机）`} modifiedAt={diffView.detail.localModifiedAt} text={diffView.detail.localText} rows={diffRows} side="local" />
          <DiffPane title={`${diffOtherName}（另一台）`} modifiedAt={diffView.detail.homeModifiedAt} text={diffView.detail.homeText} rows={diffRows} side="home" />
        </div>}
    </Dialog>}

    {confirmState && <ConfirmDialog title={confirmState.keep === 'local' ? '保留本机版本？' : '保留另一台的版本？'} titleId="docs-conflict-confirm-title" confirmLabel={resolveSubmit.pending ? '正在处理…' : (confirmState.keep === 'local' ? '确认保留本机版本' : '确认保留另一台的版本')} confirmDisabled={disabled || resolveSubmit.pending} cancelDisabled={resolveSubmit.pending} onConfirm={handleConfirmResolve} onCloseRequest={() => { if (!resolveSubmit.pending) setConfirmState(null); }}>
      <p>两台设备都会使用{confirmState.keep === 'local' ? `${selfName}（本机）` : `${confirmOtherName}（另一台）`}的「{docLabel(confirmState.conflict.path)}」，另一份修改不会自动合并进去。</p>
      <p className="settings-note">请先确认已经查看差异。操作不可撤销。</p>
      {resolveSubmit.error && <ErrorState>{resolveSubmit.error}</ErrorState>}
    </ConfirmDialog>}
  </div>;
}
