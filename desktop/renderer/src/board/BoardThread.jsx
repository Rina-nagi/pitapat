// 整件事的计划＝plan 的顺序（⛔ 勾选框、⛔ 拿 orders 的创建顺序顶替）；
// 分支与副窗；待拍板读详情的 asks 键（一件一行，带谁问的/等了多久/回复），没有这个键说「读不到」。
import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState } from '../StatusMessage.jsx';
import { percent, planView } from './board-data.js';
import useMapItemText from './useMapItemText.js';
import { threadAwaitingFinish, threadStatusText } from './thread-words.js';
import { orderStatusText } from '../orderStatus.js';
import ThreadDiscussionCard from './ThreadDiscussionCard.jsx';
import { askedAgo } from './asked-ago.js';
import { askWindowIds, askWindowName, askAuthorName } from './ask-names.js';
import Button from '../Button.jsx';
import useAskActions from './useAskActions.js';
import { resolveMessagePath } from '../messagePath.js';
import { avatarFor } from '../avatars.js';
import Tooltip from '../Tooltip.jsx';
import { useKnownSides } from '../sideDirectory.js';

const seqText = item => (item.seq !== null ? String(item.seq).padStart(2, '0') : '—');

function planRuns(items) {
  const runs = [];
  for (const item of items) {
    const last = runs[runs.length - 1];
    const folds = item.done && !item.current;
    if (folds && last?.folds) last.items.push(item);
    else runs.push({ folds, items: [item] });
  }
  return runs;
}

function PlanItem({ item }) {
  return <li className={`${item.current ? 'current' : ''}${item.done ? ' done' : ''}`}>
    <span className="plan-seq">{seqText(item)}</span>
    <span className="plan-text">{item.done ? `✓ ${item.text}` : item.text}</span>
    <span className={`plan-status status-text ${item.done ? 'status-done' : item.current ? 'status-building' : ''}`}>
      {item.orderId
        ? `${item.orderId} · ${item.done && item.orderStatus === 'cancelled' ? '已完成' : item.orderStatus ? orderStatusText(item.orderStatus) : '已挂单'}`
        : item.done ? '' : '还没开单'}
    </span>
  </li>;
}

function PlanList({ view }) {
  const [openRuns, setOpenRuns] = useState({});
  if (!view.items.length) return <EmptyState>这条主线还没写计划。</EmptyState>;
  return <ol className="order-plan">
    {planRuns(view.items).flatMap(run => {
      if (!run.folds || run.items.length < 2) return run.items.map(item => <PlanItem key={item.key} item={item} />);
      const key = run.items[0].key, open = !!openRuns[key];
      const fold = <li key={`fold-${key}`} className="plan-fold">
        <Button variant="ghost" size="compact" aria-expanded={open} onClick={() => setOpenRuns(current => ({ ...current, [key]: !open }))}>
          {open ? '▾' : '▸'} 已完成 {seqText(run.items[0])}–{seqText(run.items[run.items.length - 1])}（{run.items.length} 项）
        </Button>
      </li>;
      return open ? [fold, ...run.items.map(item => <PlanItem key={item.key} item={item} />)] : [fold];
    })}
  </ol>;
}

const isWholePath = value => /^[^\s、，；（）]+$/u.test(value);

function DesignDoc({ path, fileContext, onOpenFile }) {
  const target = fileContext && onOpenFile && isWholePath(path) ? resolveMessagePath(path, fileContext) : null;
  return target ? <Button variant="link" size="compact" onClick={() => onOpenFile(target)}>{path}</Button> : path;
}

function BranchRow({ branch, sideWindows, avatars }) {
  const windows = (Array.isArray(sideWindows) ? sideWindows : []).filter(side => side.side?.branch === branch.name);
  const side = windows.find(item => item.side.collected !== true) || windows[0];
  const name = side ? side.mouseName || side.displayName : '';
  return <div className="branch-row">
    {side ? <Tooltip text={name}><img className="branch-avatar" src={avatars[side.id] || avatarFor(side.id, undefined, name)} alt={name} /></Tooltip> : <i className="branch-avatar" aria-hidden="true" />}
    <strong>{branch.name}</strong>
    <span className="status-tag">{threadStatusText(branch.status)}</span>
  </div>;
}

function ThreadGoal({ children }) {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || open) return undefined;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [children, open]);
  return <div className="thread-goal">
    <p ref={ref} className={open ? '' : 'clamped'}>{children}</p>
    {(clipped || open) && <Button variant="link" size="compact" onClick={() => setOpen(!open)}>{open ? '收起' : '展开全部'}</Button>}
  </div>;
}

export default function BoardThread({ detail, api, projectName, recipients, undelivered = {}, submit, onSent, onConflict, onReply, onOpenMap, actions, fileContext, onOpenFile, sideWindows, sideDirectory, avatars = {} }) {
  useKnownSides(sideDirectory, askWindowIds(Array.isArray(detail.asks) ? detail.asks : [], undelivered), [detail.name]);
  const askActions = useAskActions({ api, recipients, submit, onSent, onConflict, onReply });
  const { name, project, map_item: mapItem } = detail;
  const mapLabel = useMapItemText(api, project, mapItem);
  const waiting = threadAwaitingFinish(detail);
  const view = planView(detail);
  const asks = Array.isArray(detail.asks) ? detail.asks : null;
  const branches = Array.isArray(detail.branches) ? detail.branches : [];
  const progress = detail.progress?.total > 0 ? detail.progress : null;
  const hasMap = !!project && mapItem != null && mapItem !== '';
  return <div className="board-thread">
    <section className="thread-head">
      <div className="thread-title-row">
        <span className="status-tag">{threadStatusText(detail.status)}</span>
        {detail.blocked_by && <span className="badge thread-blocked">卡住</span>}
        {waiting && <span className="badge thread-waiting">等结题</span>}
        <h2>{detail.name}</h2>
        {progress && <div className="thread-title-progress"><span className="progress"><i style={{ width: `${percent(progress)}%` }} /></span><small>{progress.done || 0} / {progress.total} 项</small></div>}
      </div>
      {(detail.design_doc || hasMap || detail.holder) && <dl className="fact-list">
        {detail.design_doc && <div><dt>方案</dt><dd><DesignDoc path={detail.design_doc} fileContext={fileContext} onOpenFile={onOpenFile} /></dd></div>}
        {hasMap && <div><dt>功能地图</dt><dd><Button variant="link" size="compact" onClick={onOpenMap}>{projectName || project} › {mapLabel || `第 ${mapItem} 项`}</Button></dd></div>}
        {detail.holder && <div><dt>在谁手里</dt><dd>{detail.holder}</dd></div>}
      </dl>}
      {detail.goal && <ThreadGoal>{detail.goal}</ThreadGoal>}
      {detail.blocked_by && <p className="thread-blocked">卡在：{detail.blocked_by}</p>}
      {detail.next && <p className="thread-next"><b>下一步</b>{detail.next}</p>}
      {actions}
    </section>
    <ThreadDiscussionCard key={detail.name} thread={detail} api={api} />
    <div className="thread-grid">
      <section className="box">
        <h3 className="thread-box-head"><span>整件事的计划{progress ? ` · 共 ${progress.total} 项` : ''}</span>{progress && <span>已完成 {progress.done || 0}</span>}</h3>
        <PlanList view={view} />
      </section>
      <div className="stack">
        <section className="box">
          <h3>分支与副窗{branches.length ? ` · ${branches.length}` : ''}</h3>
          {!branches.length && <EmptyState>还没有分支。</EmptyState>}
          {branches.map(branch => <BranchRow key={branch.name} branch={branch} sideWindows={sideWindows} avatars={avatars} />)}
        </section>
        <section className="box">
          <h3>待拍板{asks && asks.length ? ` · ${asks.length} 件` : ''}</h3>
          {!asks && <ErrorState>待拍板读不到，等下再试。</ErrorState>}
          {asks && !asks.length && <EmptyState>这条线上没有等你拍的。</EmptyState>}
          {asks && asks.map((ask) => (
            <div className="pending-question" key={ask.id}>
              <p><b>{ask.text}</b></p>
              <small>{askAuthorName(ask, recipients)} 问的 · 等了 {askedAgo(ask.asked_at, ask.asked_at_estimated)}</small>
              {ask.state === 'replied' && ask.reply && <span className="ask-replied-note">
                <small>你回过了 · 等 {askWindowName(ask, ask.reply.to, recipients, sideWindows)} 收</small>
                <small>回给 {askWindowName(ask, ask.reply.to, recipients, sideWindows)}{(ask.reply.cc || []).length ? ` · 抄送 ${ask.reply.cc.map((id) => askWindowName(ask, id, recipients, sideWindows)).join('、')}` : ''}</small>
                <p>{ask.reply.text}</p>
              </span>}
              {undelivered[ask.id] && <small className="ask-undelivered">没递到：{undelivered[ask.id].map((id) => askWindowName(ask, id, recipients, sideWindows)).join('、')}</small>}
              <div className="ask-actions"><Button variant="ghost" size="compact" className="ask-reply-open" onClick={() => onReply(ask)}>回复</Button><Button variant="ghost" size="compact" disabled={askActions.isPending(ask.id)} onClick={() => askActions.agree(ask)}>同意</Button>{ask.can_dismiss && <Button variant="ghost" size="compact" disabled={askActions.isPending(ask.id)} onClick={() => askActions.dismiss(ask)}>收起</Button>}</div>
              {askActions.errors[ask.id] && <ErrorState>{askActions.errors[ask.id]}</ErrorState>}
            </div>
          ))}
        </section>
      </div>
    </div>
  </div>;
}
