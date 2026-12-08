import React, { useState } from 'react';
import Button from './Button.jsx';
import { balanceMetric, balanceStatus } from './deviceBalances.js';
import { providerName } from './deviceUsage.js';
import { ErrorState, LoadingState } from './StatusMessage.jsx';

const name = row => row.name || row.providerName || providerName(row.providerId);
const time = value => new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function Metrics({ row }) {
  const metrics = row.metrics.map(metric => ({ ...balanceMetric(metric), id: metric.id }));
  return <div className="usage-balance-metrics">
    <div className="usage-balance-amounts">{metrics.filter(metric => metric.amount).map(metric => <div key={metric.id}><small>{metric.label}</small><strong>{metric.value} <span>{metric.unit}</span></strong></div>)}</div>
    <div className="usage-balance-extra">{metrics.filter(metric => !metric.amount).map(metric => <span key={metric.id}>{metric.label}：{metric.value}{metric.unit && ` ${metric.unit}`}</span>)}</div>
  </div>;
}
function BalanceRow({ row }) {
  return <article className="usage-balance-row" data-provider={row.providerId} data-status={row.status}>
    <h4>{name(row)}</h4>
    <div>{row.status === 'found' ? <Metrics row={row} /> : <p className="usage-balance-status">{balanceStatus(row)}</p>}
      {row.previous && <div className="usage-balance-old"><span>上次：{time(row.previous.capturedAt)} 查到 · 旧值，仅供参考</span><Metrics row={row.previous} /></div>}
    </div>
    {row.status === 'found' && <time className="usage-balance-time" dateTime={new Date(row.capturedAt).toISOString()}>{time(row.capturedAt)} 查到</time>}
  </article>;
}
export default function UsageBalances({ sectionRef, state, connected, enabled, onRefresh }) {
  const [expanded, setExpanded] = useState(false);
  const providers = connected ? state?.providers || [] : [];
  const order = { found: 0, unavailable: 1, unsupported: 2 };
  const api = providers.filter(row => !['subscription', 'not-configured'].includes(row.status)).sort((a, b) => (order[a.status] ?? 1) - (order[b.status] ?? 1));
  const missing = providers.some(row => row.reason === 'pi-usage-unavailable');
  return <section ref={sectionRef} className="usage-balances" aria-label="余额">
    <div className="usage-balances-heading"><h3>余额</h3><Button busy={state?.refreshing} disabled={!enabled || !connected} onClick={onRefresh}>{state?.refreshing ? '正在查…' : '再查一次'}</Button></div>
    <p className="usage-balance-note">只看这台设备 · 余额不随「今天 / 这一周」切换</p>
    {!connected ? <p className="usage-balance-feedback" role="status">设备离线，连回来以后再查。</p> : <>
      {state?.readingSelection === 'api' && <div className="usage-balance-feedback"><LoadingState as="div">正在读取这台设备的余额…</LoadingState></div>}
      {state?.error && <div className="usage-balance-feedback"><ErrorState as="div">{state.error}</ErrorState></div>}
      {missing && <p className="usage-balance-feedback">这台还不能查余额：没装余额查询组件（pi-usage）。不是没钱，也不是没配 API key；请在这台设备装好组件后再查。</p>}
      {api.slice(0, expanded ? api.length : 4).map(row => <BalanceRow key={row.providerId} row={row} />)}
      {api.length > 4 && <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起其他家' : `展开其余 ${api.length - 4} 家`}</Button>}
      {['subscription', 'not-configured'].map(status => {
        const rows = providers.filter(row => row.status === status);
        return rows.length > 0 && <details className="usage-balance-fold" key={status}><summary>{status === 'subscription' ? `订阅登录 ${rows.length} 家 · 没去查余额` : `未配置的家（${rows.length} 家）`}</summary>{rows.map(row => <div key={row.providerId}><strong>{name(row)}</strong><p>{balanceStatus(row)}</p></div>)}</details>;
      })}
    </>}
  </section>;
}
