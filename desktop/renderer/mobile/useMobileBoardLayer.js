import { useEffect, useRef, useState } from 'react';
import { createAskReplyDraft } from '../src/board/useAskReply.js';

const freshData = () => ({ session: {}, drafts: new Map(), undelivered: {}, revision: 0 });

export function boardHeading({ boardPath, boardAsk, boardOrder, boardFrom }) {
  const top = boardPath[boardPath.length - 1];
  if (!top && !boardAsk && !boardOrder) return { title: null, back: null };
  const below = boardAsk || boardOrder ? top : boardPath[boardPath.length - 2];
  const title = boardOrder || (boardAsk ? '回复' : top.kind === 'map' ? `${top.name} · 功能地图` : top.name);
  const back = !below ? boardFrom === 'project' ? '返回 project' : '返回看板' : below.kind === 'map' ? '返回功能地图' : '返回线详情';
  return { title, back };
}

export default function useMobileBoardLayer(dashboardView) {
  const [boardPath, setPath] = useState([]), [boardAsk, setAsk] = useState(null), [boardOrder, setOrder] = useState(null), [boardTab, setTab] = useState('pending');
  const [boardData, setData] = useState(freshData), [boardFrom, setFrom] = useState(null);
  const [boardKept] = useState(() => ({ tops: new WeakMap(), maps: new WeakMap() }));
  const latest = useRef(null); latest.current = { ask: boardAsk, data: boardData };
  useEffect(() => {
    if (dashboardView === 'work') return;
    setPath([]); setAsk(null); setOrder(null); setTab('pending'); setData(freshData()); setFrom(null);
  }, [dashboardView]);
  const push = entry => setPath(current => [...current, entry]);
  const openReply = ask => {
    setData(current => current.drafts.has(ask.id) ? current : { ...current, drafts: new Map(current.drafts).set(ask.id, createAskReplyDraft()) });
    setAsk(ask);
  };
  return {
    view: { boardPath, boardAsk, boardOrder, boardTab, boardData, boardFrom, boardKept },
    setTab,
    guarded: guard => ({
      openThread: guard(name => push({ kind: 'thread', name })),
      openMap: guard((project, name, item = null) => push({ kind: 'map', project, name, item })),
      openOrder: guard(setOrder),
      openReply: guard(openReply),
    }),
    openFromProject: entry => { setFrom('project'); setPath([entry]); setAsk(null); setOrder(null); },
    updateDraft: (id, update) => setData(current => {
      const draft = current.drafts.get(id);
      return current.session === boardData.session && draft ? { ...current, drafts: new Map(current.drafts).set(id, update(draft)) } : current;
    }),
    refresh: () => setData(current => current.session === boardData.session ? { ...current, revision: current.revision + 1 } : current),
    replySent: (ask, missed) => {
      if (latest.current.data.session !== boardData.session) return false;
      setData(current => ({ ...current, revision: current.revision + 1, undelivered: { ...current.undelivered, [ask.id]: missed } }));
      return latest.current.ask?.id === ask.id;
    },
    close: top => {
      if (top === 'board-order') setOrder(null);
      else if (top === 'board-reply') setAsk(null);
      else setPath(current => current.slice(0, -1));
    },
    land: (target, reply) => {
      setOrder(target?.kind === 'order' ? target.id : null); setPath([]); setAsk(null); setFrom(null);
      if (target?.kind === 'ask') { setTab('pending'); if (target.ask) reply(target.ask); }
    },
  };
}
