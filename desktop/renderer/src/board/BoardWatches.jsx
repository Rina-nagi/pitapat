import { EmptyState, ErrorState, LoadingState } from '../StatusMessage.jsx';
import React, { useEffect, useRef, useState } from 'react';
import Button from '../Button.jsx';
import { useBoardRead, useBoardReader } from './board-read-store.js';
import { askerName } from './ask-names.js';
import { isLiveWatch, sortWatches, watchStatus, watchTime } from './private-watch-data.js';
import PageMore from './PageMore.jsx';
import { usePageTail, watchKey, watchPage } from './threadPages.js';
import './private-watch.css';

const OPEN_WATCHES = '/api/thread-watches?open=1';
const ENDED_WATCHES = '/api/thread-watches?ended=1&limit=20';

function privateNamesRead(api, names) {
  return async ({ signal, readStep, commit }) => {
    const batches = [];
    for (let at = 0; at < names.length; at += 50) batches.push(names.slice(at, at + 50));
    try {
      const found = await Promise.all(batches.map(batch => readStep(() => api(`/api/threads?space=private&${batch.map(name => `thread=${encodeURIComponent(name)}`).join('&')}`, { signal }))));
      commit(found.flatMap(payload => (Array.isArray(payload?.threads) ? payload.threads : []).map(thread => thread.name)));
    } catch { commit([]); }
  };
}

export default function BoardWatches({ api, recipients }) {
  const [shown, watches] = useBoardReader({ open: null, ended: null, failed: false }, [api]);
  const ended = usePageTail(api, [ENDED_WATCHES], shown.ended ? [shown.ended] : [], { pageOf: watchPage, keyOf: watchKey });
  const items = shown.open ? [...shown.open, ...ended.rows] : null;
  const threadNames = [...new Set((items || []).map(watch => watch.thread))];
  const privateNames = useBoardRead([], [api, threadNames.join('\u0000')], privateNamesRead(api, threadNames));
  const [actions, setActions] = useState({ api, rows: {} });
  const session = useRef(null);
  useEffect(() => {
    const watchStore = watches.current;
    const load = () => watchStore.read(async ({ signal, readStep, patch }) => {
      try {
        const [open, endedPage] = await Promise.all([readStep(() => api(OPEN_WATCHES, { signal })), readStep(() => api(ENDED_WATCHES, { signal }))]);
        if (signal.aborted) return;
        const endedHead = { path: ENDED_WATCHES, ...watchPage(endedPage) };
        ended.cancelPending();
        patch({ open, ended: endedHead, failed: false });
      } catch { patch({ failed: true }); }
    }, { replace: true });
    session.current = { api, stopping: new Set(), load };
    setActions({ api, rows: {} });
    load();
    const timer = setInterval(load, 10000);
    return () => { session.current = null; clearInterval(timer); };
  }, [api]);

  async function stop(watch) {
    const current = session.current;
    if (!current || current.api !== api || current.stopping.has(watch.thread)) return;
    current.stopping.add(watch.thread);
    const update = row => setActions(value => ({ api, rows: { ...value.rows, [watch.id]: row } }));
    update({ busy: true, message: '', failed: false });
    try {
      await api(`/api/thread-watches/${encodeURIComponent(watch.thread)}`, { method: 'DELETE' });
      if (session.current !== current) return;
      update({ busy: false, message: '', failed: false });
      current.load();
    } catch (error) {
      if (session.current !== current) return;
      const ended = error.message === 'no_active_watch';
      update({ busy: false, message: ended ? '它已经结束了' : '停不掉，等下再试', failed: !ended });
      if (ended) current.load();
    } finally { current.stopping.delete(watch.thread); }
  }

  const names = new Set(privateNames);
  const rows = actions.api === api ? actions.rows : {};
  return <section className="private-watch-page board-watches">
    {shown.failed && <ErrorState>盯梢列表读不到，等下自动再读。</ErrorState>}
    {items === null && !shown.failed && <LoadingState>正在读取盯梢…</LoadingState>}
    {items?.length === 0 && ended.nextCursor == null && !shown.failed && <EmptyState>还没有盯梢</EmptyState>}
    {!!items?.length && <table className="watch-table">
      <thead><tr><th>谁</th><th>哪条线</th><th>等什么</th><th>几点响</th><th>状态</th></tr></thead>
      <tbody>{sortWatches(items).map(watch => {
        const live = isLiveWatch(watch), status = watchStatus(watch), action = rows[watch.id];
        return <tr key={watch.id} className={`watch-row${live ? '' : ' ended'}`}>
          <td data-label="谁">{askerName(watch.owner, recipients)}</td>
          <td data-label="哪条线"><strong>{watch.thread}</strong>{names.has(watch.thread) && <small className="watch-private-label">私有线</small>}</td>
          <td data-label="等什么">{watch.waiting_for}</td>
          <td data-label="几点响"><time dateTime={watch.fire_at}>{watchTime(watch.fire_at)}</time>{(live || watch.state === 'done') && <small>{live ? '只响一次' : '响过了'}</small>}</td>
          <td data-label="状态"><span className="watch-status">{status.label}</span>{status.note && <small>{status.note}</small>}
            {live && <Button size="compact" variant="ghost" busy={!!action?.busy} onClick={() => stop(watch)} aria-label={`停盯梢：${watch.thread}`}>停</Button>}
            {action?.message && (action.failed ? <ErrorState>{action.message}</ErrorState> : <small className="watch-action-note" role="status">{action.message}</small>)}
          </td>
        </tr>;
      })}</tbody>
    </table>}
    <PageMore pages={ended} text="再看 20 条" />
  </section>;
}
