import React, { useCallback, useEffect, useRef, useState } from 'react';
import Button from './Button.jsx';
import PageEnd from './PageEnd.jsx';
import { LoadingState, EmptyState, ErrorState } from './StatusMessage.jsx';
import { profileError } from './profileActions.js';
import { useSubmitEach } from './useSubmit.js';
import { usePagedSelection } from './pagedSelection.js';

const restoreErrors = {
  already_active: '这个工作区或它的窗口已经在列表里，不用再恢复。',
  workdir_missing: '工作区文件夹已经不在原来的位置，暂时不能恢复。',
  workdir_taken: '这个文件夹已被别的工作区使用，暂时不能恢复。',
  roster_conflict: '归档里的配置与当前工作区冲突，暂时不能恢复。',
  already_restored: '这份归档已经恢复过了，不用再恢复。',
  archive_unreadable: '归档文件读不出来，暂时不能恢复。',
};

const rowsOfPage = page => page.archives;
const archiveRowKey = row => row.id;

export default function ArchivedWorkspaces({ onRead, onRestore, disabled }) {
  const [errors, setErrors] = useState({}), [refresh, setRefresh] = useState(0);
  const { isPending, run } = useSubmitEach();
  const reading = useRef(onRead);
  useEffect(() => { reading.current = onRead; }, [onRead]);
  const read = useCallback((cursor, signal) => reading.current(cursor, signal), [refresh]);
  const pages = usePagedSelection(read, rowsOfPage, archiveRowKey, !disabled);
  const rows = pages.data?.rows ?? null;
  const replaceRow = archive => {
    const update = data => ({ ...data, rows: data.rows.map(row => row.id === archive.id ? archive : row) });
    pages.edit(update, update);
  };
  const restore = row => {
    if (disabled) return;
    return run(row.id, () => {
      setErrors(current => ({ ...current, [row.id]: '' }));
      return onRestore(row.id);
    }, {
      onSuccess: result => replaceRow(result.archive),
      onError: error => setErrors(current => ({ ...current, [row.id]: restoreErrors[error.code] || profileError(error, '恢复') })),
    });
  };
  return <section className="settings-section" aria-labelledby="archived-workspaces-title">
    <div className="settings-section-heading"><h2 id="archived-workspaces-title">已归档的工作区</h2><Button size="compact" onClick={() => setRefresh(value => value + 1)} disabled={disabled || pages.loading || !!rows?.some(row => isPending(row.id))}>刷新</Button></div>
    {disabled ? <p className="settings-note">连接恢复后再读取归档。</p> : pages.loading && !rows && <LoadingState>正在读取归档…</LoadingState>}
    {pages.error && !rows?.length && <ErrorState>{profileError(pages.error, '读取')}</ErrorState>}
    {!disabled && !pages.loading && !pages.error && rows?.length === 0 && <EmptyState>还没有归档的工作区。</EmptyState>}
    <div className="settings-archives">{(rows || []).map(row => <article className="settings-archive" key={row.id}>
      <h3>{row.workspaceName || row.workspaceId || '读不出的归档'}</h3>
      {row.unreadable ? <ErrorState>归档文件读不出来。</ErrorState> : <><dl><dt>鼠名</dt><dd>{row.mouseName}</dd><dt>文件夹</dt><dd>{row.workDir}</dd><dt>窗口</dt><dd>{row.windowCount} 只</dd><dt>归档时间</dt><dd>{new Date(row.archivedAt).toLocaleString()}</dd><dt>文件夹状态</dt><dd>{row.workDirExists ? '还在原来的位置' : '不在原来的位置'}</dd></dl>{row.avatarSkipped && <p className="settings-note">归档时没有存下头像。</p>}</>}
      {row.restoredAt ? <p className="settings-note">已恢复 · {new Date(row.restoredAt).toLocaleString()}</p> : row.active ? <p className="settings-note">工作区已经在列表里。</p> : <Button onClick={() => restore(row)} disabled={disabled || row.unreadable} busy={isPending(row.id)}>恢复</Button>}
      {errors[row.id] && <ErrorState>{errors[row.id]}</ErrorState>}
    </article>)}</div>
    {!disabled && rows?.length > 0 && <PageEnd loading={pages.loading} error={pages.error} nextCursor={pages.data?.page.nextCursor ?? null}
      errorText="归档列表没读到" onMore={pages.more} loadingText="正在读取归档…" moreText="更早的归档" endText="" />}
  </section>;
}
