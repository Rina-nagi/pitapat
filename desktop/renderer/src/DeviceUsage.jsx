import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import UsageDetails from './UsageDetails.jsx';
import Button from './Button.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import UsageBalances from './UsageBalances.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { createBalanceReader } from './deviceBalances.js';
import { count, createUsageReader, hitRate, money, providerName, tokenFields, usageSelection, usageUpgrade, yuanPerDollar } from './deviceUsage.js';

export function UsageSummary({ total }) {
  return <div className="usage-summary">{[['花了', money(total.listPriceUsd)], ['调了几次', count(total.calls)], ['均价 / 次', total.calls ? money(total.listPriceUsd / total.calls) : '—'], ['平均命中率', hitRate(total)]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>;
}
export function UsageNotes({ data, billing }) {
  return <div className="usage-notes">{data.total.withoutListPrice > 0 && <p>有 {count(data.total.withoutListPrice)} 次没有单价，没算进去</p>}{data.unknown > 0 && <p>另有 {count(data.unknown)} 次分不清是订阅还是按量（Claude 窗口用令牌登录时、以前的旧账），没算在上面两页里。</p>}{billing === 'subscription' ? <p>订阅登录的不按次扣钱。最后一栏是「这些量要是填 key 按量付，照价目表大约要多少」，看订阅帮你省了多少用。</p> : <><p>这一栏是真扣的钱：照各家价目表乘出来，按 1 美元 ＝ {yuanPerDollar} 元换成人民币。价目表里查不到单价的型号写「—」，合计里不算。</p><p>这一版没算进去的：Claude 窗口里子代理的调用、Pi 自己做摘要和工具里的调用；被打断的调用只记到打断前收到的那部分，所以只会比真的少。</p></>}</div>;
}
function UsageTable({ data, billing, by, agents, mobile }) {
  const fields = Object.keys(tokenFields), agent = by === 'agent';
  const cells = row => <><td>{count(row.calls)}</td>{fields.map(field => <td key={field}>{count(row[field])}</td>)}{billing === 'subscription' && <td className="usage-hit-rate">{hitRate(row)}</td>}<td>{money(row.listPriceUsd)}</td></>;
  if (mobile) return <div className="mobile-usage-groups">{[...data.groups, { ...data.total, key: 'total' }].map((row, index) => <article className="mobile-usage-group" key={index}><div className="usage-card-heading"><h3>{index === data.groups.length ? '合计' : agent ? agents[row.key]?.displayName || row.key : row.key}</h3>{billing === 'subscription' && <div className="usage-card-hit"><strong>{hitRate(row)}</strong><span>平均命中率</span></div>}</div>{agent && index < data.groups.length && <p>{row.providers?.map(providerName).join('、') || '—'} {billing === 'subscription' ? '订阅' : '填的 key'}</p>}<dl>{[['调了几次', count(row.calls)], ...fields.map(field => [tokenFields[field], count(row[field])]), [billing === 'subscription' ? '按量付的话约' : '花了', money(row.listPriceUsd)]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></article>)}</div>;
  return <div className="device-table-scroll"><table className="usage-table"><thead><tr><th scope="col">{agent ? '谁' : '型号'}</th>{agent && <th scope="col" className="usage-login">登录</th>}<th scope="col">调了几次</th>{Object.values(tokenFields).map(label => <th scope="col" key={label}>{label}</th>)}{billing === 'subscription' && <th scope="col" className="usage-hit-rate">平均命中率</th>}<th scope="col">{billing === 'subscription' ? '按量付的话约' : '花了'}</th></tr></thead><tbody>{data.groups.map(row => <tr key={row.key}><th scope="row">{agent ? agents[row.key]?.displayName || row.key : row.key}</th>{agent && <td className="usage-login">{row.providers?.map(providerName).join('、') || '—'} {billing === 'subscription' ? '订阅' : '填的 key'}</td>}{cells(row)}</tr>)}</tbody><tfoot><tr><th scope="row">合计</th>{agent && <td className="usage-login">—</td>}{cells(data.total)}</tr></tfoot></table></div>;
}
function selectionLabel(selection) {
  const [period, billing, by, detail] = JSON.parse(selection);
  return `${period === 'today' ? '今天' : '这一周'} · ${detail ? 'API 详情' : `${billing === 'subscription' ? '订阅' : 'API'} · ${by === 'agent' ? '按小机' : '按型号'}`}`;
}
export default function DeviceUsage({ client, agents = {}, connected, health, revision, visible, detail, onDetail, mobile = false }) {
  const [reader] = useState(() => createUsageReader(client)), [state, setState] = useState(reader.snapshot);
  const [balanceReader] = useState(() => createBalanceReader(client)), [balanceState, setBalanceState] = useState(balanceReader.snapshot);
  const balanceSection = useRef(null), [balancesInView, setBalancesInView] = useState(false);
  const [period, setPeriod] = useState('today'), [billing, setBilling] = useState('subscription'), [by, setBy] = useState('agent');
  const section = useRef(null), [inView, setInView] = useState(false), [foreground, setForeground] = useState(true);
  const supported = health ? health.capabilities?.includes('usage') === true : null;
  const enabled = visible && connected && inView && foreground;
  useLayoutEffect(() => { const remove = reader.subscribe(setState); return () => { remove(); reader.dispose(); }; }, [reader]);
  useEffect(() => { const remove = balanceReader.subscribe(setBalanceState); return () => { remove(); balanceReader.dispose(); }; }, [balanceReader]);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const change = () => setForeground(document.visibilityState !== 'hidden');
    change(); document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') { setInView(true); return; }
    const observer = new IntersectionObserver(entries => setInView(entries.some(entry => entry.isIntersecting)));
    if (section.current) observer.observe(section.current);
    return () => observer.disconnect();
  }, [detail]);
  useEffect(() => {
    setBalancesInView(false);
    if (typeof IntersectionObserver === 'undefined') { setBalancesInView(true); return; }
    const observer = new IntersectionObserver(entries => setBalancesInView(entries.some(entry => entry.isIntersecting)));
    if (balanceSection.current) observer.observe(balanceSection.current);
    return () => observer.disconnect();
  }, [billing, detail, client, revision]);
  const viewBilling = detail ? 'metered' : billing, viewBy = viewBilling === 'metered' ? 'agent' : by;
  useLayoutEffect(() => { reader.setView({ active: enabled, supported, revision, period, billing: viewBilling, by: viewBy, detail }); }, [reader, enabled, supported, revision, period, viewBilling, viewBy, detail]);
  const controls = <SegmentedControl className="usage-switch" aria-label="用量时间">{[['today', '今天'], ['week', '这一周']].map(([value, label]) => <Button key={value} aria-pressed={period === value} onClick={() => setPeriod(value)}>{label}</Button>)}</SegmentedControl>;
  const selection = usageSelection({ period, billing: viewBilling, by: viewBy, detail });
  const gate = supported === false ? 'legacy' : supported === true && state.connectionRevision === revision ? state.gate : null;
  const data = gate === 'available' ? state.data : null;
  const retained = !!data && state.dataSelection !== selection;
  const [, shownBilling, shownBy, shownDetail] = data ? JSON.parse(state.dataSelection) : [];
  const error = state.selection === selection && state.connectionRevision === revision ? state.error : '';
  const reading = state.readingSelection === selection && state.loading;
  const status = error ? `${selectionLabel(selection)}：${error}` : `正在读用量… ${selectionLabel(selection)}`;
  const balancesEnabled = visible && connected && foreground && balancesInView && gate === 'available' && billing === 'metered' && !detail;
  useEffect(() => { balanceReader.setView({ client, revision, visible, active: balancesEnabled }); }, [balanceReader, client, revision, visible, balancesEnabled]);
  const balances = visible && balanceState.client === client && balanceState.revision === revision ? balanceState : null;
  const feedback = !connected ? <p className="device-note">连上以后这里接着显示</p> : !health ? <LoadingState>正在读后台状态…</LoadingState> : gate === 'legacy' ? <p className="usage-upgrade" role="status">{usageUpgrade}</p> : !data || (error && !retained) ? (error ? <ErrorState>{status}</ErrorState> : <LoadingState>{status}</LoadingState>) : null;
  return <section ref={section} className={`device-section device-usage${detail ? ' usage-detail' : ''}`} aria-label={detail ? 'API 调用详情' : '花了多少'}>
    {detail ? <><div className="usage-heading"><Button variant="link" className="usage-back" onClick={() => onDetail(false)}>‹ 花了多少</Button>{controls}</div><h2>API · 按次详情</h2></> : <div className="usage-heading"><h2>花了多少</h2>{controls}</div>}
    {feedback}
    {connected && gate === 'available' && !detail && <SegmentedControl className="usage-tabs" aria-label="用量种类">{[['subscription', '订阅'], ['metered', 'API']].map(([value, label]) => <Button key={value} aria-pressed={billing === value} onClick={() => setBilling(value)}>{label}</Button>)}</SegmentedControl>}
    {!detail && billing === 'metered' && <UsageBalances key={`${client.deviceId}:${revision}`} sectionRef={balanceSection} state={balances} connected={connected} enabled={balancesEnabled} onRefresh={balanceReader.refresh} />}
    {connected && gate === 'available' && !detail && billing === 'subscription' && <div className="usage-table-heading"><SegmentedControl className="usage-switch" aria-label="用量分组">{[['agent', '按小机'], ['model', '按型号']].map(([value, label]) => <Button key={value} aria-pressed={by === value} onClick={() => setBy(value)}>{label}</Button>)}</SegmentedControl></div>}
    {connected && data && <>
      <p className="usage-asof">{retained && <strong>下方仍显示「{selectionLabel(state.dataSelection)}」 · </strong>}{new Date(data.range.from).toLocaleString('zh-CN')} — {new Date(data.range.to).toLocaleString('zh-CN')}<span role="status">{(retained || reading) && ` · ${status}`}</span></p>
      {shownDetail ? <UsageDetails data={data} agents={agents} enabled={enabled && !retained} loading={state.loading || state.more} retained={retained} error={error} onMore={reader.more} summary={<UsageSummary total={data.total} />} notes={<UsageNotes data={data} billing="metered" />} /> : <>
        {shownBilling === 'metered' && <UsageSummary total={data.total} />}
        {shownBilling === 'metered' && <div className="usage-table-heading"><span>按小机</span><Button variant="link" className="usage-link" disabled={retained} onClick={() => onDetail(true)}>详情 ›</Button></div>}
        <UsageTable mobile={mobile} data={data} billing={shownBilling} by={shownBy} agents={agents} />
        {shownBilling === 'metered' && data.total.calls === 0 && <EmptyState>这段时间没有填 key 的调用</EmptyState>}
        {shownBilling === 'subscription' && <p className="usage-hit-note">这里是这台设备记录到的调用，不是订阅账号在所有地方的实时缓存率。合计按输入 token 总量计算，不把各行百分比直接平均；没有输入量时显示「—」。</p>}
        <UsageNotes data={data} billing={shownBilling} />
      </>}
    </>}
  </section>;
}
