import React from 'react';
import { callerNames, count, hitRate, money, tokenFields } from './deviceUsage.js';
import PageEnd from './PageEnd.jsx';
import { EmptyState } from './StatusMessage.jsx';

function Tokens({ row }) {
  return <div className="usage-tokens">{Object.entries(tokenFields).map(([field, label]) => <span key={field}>{label}<strong>{count(row[field])}</strong></span>)}</div>;
}
export default function UsageDetails({ data, agents, enabled, loading, retained, error, onMore, summary, notes }) {
  return <>{summary}<Tokens row={data.total} />{data.rows.length === 0 && <EmptyState>这段时间没有填 key 的调用</EmptyState>}<div className="usage-calls">{data.rows.map((row, index) => <article className="usage-call" key={index}>
    <div className="usage-call-heading"><time dateTime={row.ts}>{new Date(row.ts).toLocaleString('zh-CN')}</time><strong>{agents[row.agent]?.displayName || row.agent}</strong>{Object.hasOwn(callerNames, row.caller) && <span className="usage-caller">{callerNames[row.caller]}</span>}<span className="usage-model">{row.model || '—'}</span><span className="usage-hit">命中 {hitRate(row)}</span><strong>{money(row.listPriceUsd)}</strong></div><Tokens row={row} />
  </article>)}</div><PageEnd className="usage-end" enabled={enabled} retained={retained} loading={loading} error={data.nextCursor != null && error} nextCursor={data.nextCursor} onMore={onMore} loadingText="正在读用量…" moreText="更早的调用" />{notes}</>;
}
