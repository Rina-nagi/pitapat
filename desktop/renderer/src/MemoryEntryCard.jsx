import React from 'react';
import Button from './Button.jsx';
import { memoryBonusScales, memoryDate, memoryKeyGroups, memoryTitle } from './memoryEntryPresentation.js';

export default function MemoryEntryCard({ entry, expanded, busy, onToggle, onEdit, onDelete, onApprove, onOpenSimilar, onOpenLink, onReturnLink, entriesById, children }) {
  const external = entry.source === 'external';
  const similarId = entry.reviewReason?.startsWith('similar:') ? entry.reviewReason.slice(8) : null;
  const topics = entry.topics || [], links = entry.links || [];
  const hasBonus = topics.length || links.length || memoryBonusScales.some(({ field }) => Number.isFinite(entry[field]));
  return <article className="memory-entry" data-memory-id={entry.id}>
    <Button variant="card" className="memory-entry-open" aria-expanded={expanded} disabled={busy} onClick={onToggle}>
      <span className="memory-entry-heading">{entry.focus && <span className="memory-focus">{entry.focus}</span>}<strong>{memoryTitle(entry)}</strong><span className={entry.status === 'review' ? 'memory-review' : 'memory-current'}>{external ? '外部 · 只读' : entry.status === 'review' ? '待审' : '已留下'}</span></span>
      {!expanded && <span className="memory-preview">{entry.content}</span>}
      <span className="memory-entry-meta">{external ? '外部库条目' : entry.source === 'hand' ? '自己写的' : '导入的'} · {expanded ? '收起' : '展开条目'}</span>
    </Button>
    {expanded && <div className="memory-entry-details">
      {children || <>
      {entry.reviewReason && <p className="memory-review-reason">{entry.reviewReason === 'not_callable' ? '触发词都太常用，靠触发词叫不出来' : similarId ? <>跟另一条很像 <Button variant="ghost" size="compact" disabled={busy} onClick={() => onOpenSimilar(similarId)}>看那一条</Button></> : entry.reviewReason}</p>}
      <p className="memory-full-content">{entry.content}</p>
      <section><h3>原话 {!external && <span className="memory-entry-meta">{entry.quoteChecked ? '核过' : '没核'}</span>}</h3><p className="memory-quote">{entry.quote || '没有填写原话'}</p></section>
      {!external && <div className="memory-keys">{memoryKeyGroups.map(group => <section key={group.field}><h3>{group.title}</h3><p>{entry[group.field].length ? entry[group.field].join(' · ') : '未设置'}</p><p className="memory-help">{group.hint}</p></section>)}</div>}
      <section className="memory-bonus">
        <h3>加成信息 <span className="memory-help">· 都可以不填</span></h3>
        {!hasBonus ? <p className="memory-help">未填写加成信息</p> : <>
          <div><strong>话题</strong>{topics.length ? <ul className="memory-bonus-topics">{topics.map((topic, index) => <li key={index}>{topic}</li>)}</ul> : <p className="memory-help">未填写</p>}</div>
          <div className="memory-bonus-scales">{memoryBonusScales.map(({ field, title, low, high, min }) => {
            const value = entry[field];
            return <div key={field} className="memory-bonus-scale">
              <strong>{title}</strong>
              {Number.isFinite(value) ? <>
                <div className="memory-bonus-track" role="meter" aria-label={title} aria-valuemin={min} aria-valuemax={1} aria-valuenow={value} aria-valuetext={`${low}到${high}：${value}`} style={{ '--memory-bonus-position': `${(value - min) / (1 - min) * 100}%` }} />
                <div className="memory-bonus-ends memory-help" aria-hidden="true"><span>{low}</span><span>{high}</span></div>
              </> : <p className="memory-help">未填写</p>}
            </div>;
          })}</div>
          <div><strong>连线</strong>{links.length ? <ul className="memory-bonus-links">{links.map((link, index) => {
            const target = entriesById?.get(link.to);
            return <li key={index}>
              {target ? <Button size="compact" variant="ghost" className="memory-bonus-link" disabled={busy} onClick={() => onOpenLink(String(link.to))}>看那一条：{memoryTitle(target)}</Button> : <p className="memory-help">{external ? '那一条还没读到，往下翻读到以后再点。' : '另一条不在当前列表里，请刷新列表。'}</p>}
              <p className="memory-help">{typeof link.label === 'string' && link.label ? `${link.label} · ` : ''}{link.why}</p>
            </li>;
          })}</ul> : <p className="memory-help">未填写</p>}</div>
        </>}
      </section>
      <dl className="memory-dates">{[['发生时间', entry.happenedAt || '未填写'], ...(!external ? [['写入时刻', memoryDate(entry.createdAt)]] : []), ['改过的时刻', memoryDate(entry.updatedAt)]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {(!external || onReturnLink) && <div className="memory-actions">{!external && <><Button disabled={busy} onClick={onEdit}>修改</Button>{entry.status === 'review' && <Button variant="primary" disabled={busy} onClick={onApprove}>留下</Button>}<Button variant="ghost" disabled={busy} onClick={onDelete}>删除</Button></>}{onReturnLink && <Button disabled={busy} onClick={onReturnLink}>返回原条目</Button>}</div>}
      </>}
    </div>}
  </article>;
}
