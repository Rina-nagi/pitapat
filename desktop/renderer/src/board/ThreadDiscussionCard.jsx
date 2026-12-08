import React, { useEffect, useMemo, useState } from 'react';
import Button from '../Button.jsx';
import { useBoardReader } from './board-read-store.js';
import { EmptyState, LoadingState } from '../StatusMessage.jsx';
import { threadLogTime } from './board-data.js';
import Tooltip from '../Tooltip.jsx';
import ThreadLog from './ThreadLog.jsx';
import { discussionLogReader } from './threadLogReader.js';

export default function ThreadDiscussionCard({ thread, api }) {
  const [opened, setOpened] = useState('');
  const name = thread.name;
  const [current, reader] = useBoardReader(null, [api, name]);
  const readPage = useMemo(() => discussionLogReader(api, name), [api, name]);
  useEffect(() => { setOpened(''); }, [api, name]);

  const expanded = opened === name;
  const load = () => reader.current.read(async ({ signal, readStep, commit }) => {
    commit({ state: 'loading', log: [], cursor: null });
    const detail = await readStep(() => api(`/api/threads/${encodeURIComponent(name)}?discussion=1&paged=1`, { signal }));
    if (!Array.isArray(detail?.discussion_log)) throw new Error('discussion_log missing');
    commit({ state: 'ok', log: detail.discussion_log, cursor: detail.discussion_cursor ?? null });
  }, { onError: (_error, { commit }) => commit({ state: 'error', log: [], cursor: null }) });
  function toggle() {
    setOpened(expanded ? '' : thread.name);
    if (!expanded && current?.state !== 'ok') load();
  }

  if (!(thread.discussion_log_count > 0) && !thread.settled) return null;
  return <section className="discussion-card">
    <Button variant="ghost" className="discussion-head" aria-expanded={expanded} onClick={toggle}>
      <Tooltip text={thread.settled || '还没写'}><span>{expanded ? '▾' : '▸'} 讨论期 {thread.discussion_log_count || 0} 条 · 现在（最后）：{thread.settled || '还没写'}</span></Tooltip>
    </Button>
    {expanded && <div className="discussion-body">
      <p><b>现在（最后的样子）：</b>{thread.settled || '还没写'}</p>
      {(!current || current.state === 'loading') && <LoadingState>讨论期读取中…</LoadingState>}
      {current?.state === 'error' && <Button variant="link" size="compact" className="discussion-retry" onClick={load}>讨论期读不到，点一下再试</Button>}
      {current?.state === 'ok' && (current.log.length ? <ThreadLog readPage={readPage} view={`${name}\u0000discussion`} latest={current.log} cursor={current.cursor}
        moreText="更早的" errorText="更早的日志没能读到。"
        renderEntry={(entry, index) => <div className="thread-log-line" key={entry.id ?? index}>
          {threadLogTime(entry) && <time>{threadLogTime(entry)}</time>}
          <span className="thread-log-who">{entry.who}</span><span>{entry.what}</span>
        </div>} /> : <EmptyState>没有讨论日志。</EmptyState>)}
    </div>}
  </section>;
}
