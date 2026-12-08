import React, { useEffect, useState } from 'react';
import Button from './Button.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { messageTime } from './timeText.js';
import { createWorkspaceHooksReader } from './workspaceHookReads.js';
import { groupHooksByEvent, hookManifestPath, hookMatcherText, hookTimeoutText } from './hookText.js';
import './workspace-hooks.css';

const brandStates = { runs: '', runs_no_context: '照跑，补的话不送', never: '不会响', not_on_platform: '这台电脑上不跑' };
const unsupportedReasons = { not_command: '让 AI 判的那种，App 只跑命令', event: 'App 只接五个时机' };

function HookBrands({ brands, states }) {
  return <span className="workspace-hook-brands">{brands.map(({ key, label }) => {
    const note = brandStates[states[key]];
    return <span key={key} className={`workspace-hook-brand${note ? ' muted' : ''}`}>{note ? `${label}：${note}` : label}</span>;
  })}</span>;
}

function HookRow({ entry, brands }) {
  const failed = entry.failures.count > 0, last = entry.failures.last;
  return <>
    <tr className={failed ? 'failed' : undefined}>
      <td><code>{entry.command}</code></td>
      <td>{hookMatcherText(entry.matcher)}</td>
      <td className="workspace-hook-short">{hookTimeoutText(entry.timeout)}</td>
      <td className="workspace-hook-short">{entry.onFailure === 'block' ? <span aria-label="是">✓</span> : '—'}</td>
      <td><HookBrands brands={brands} states={entry.brands} /></td>
    </tr>
    {failed && <tr className="failed workspace-hook-failure"><td colSpan={5}>最近坏了 {entry.failures.count} 次{last && `：最近一次 ${messageTime(last.time)} · ${last.windowName ?? '已删的窗口'}${last.detail ? ` · ${last.detail}` : ''}`}</td></tr>}
  </>;
}

function HookTable({ data }) {
  return <table className="workspace-hook-table">
    <thead><tr><th scope="col">跑哪个脚本</th><th scope="col">管哪些工具</th><th scope="col">限时</th><th scope="col">坏了也拦</th><th scope="col">哪家跑</th></tr></thead>
    {groupHooksByEvent([...data.entries, ...data.unattributed]).map(group => <tbody key={group.event}>
      <tr><th scope="rowgroup" colSpan={5}>{group.name}</th></tr>
      {group.items.filter(item => item.brands).map((entry, index) => <HookRow key={index} entry={entry} brands={data.brands} />)}
      {group.items.filter(item => !item.brands).map(item => <tr key={item.hookName} className="workspace-hook-unattributed"><td colSpan={5}>Claude 报了 {item.count} 次坏，没说是哪一条{item.last && `（最近一次 ${messageTime(item.last.time)} · ${item.last.windowName ?? '已删的窗口'}）`}</td></tr>)}
    </tbody>)}
  </table>;
}

function HookExtras({ data }) {
  return <>
    {data.unsupported.length > 0 && <section className="workspace-hook-extra" aria-labelledby="workspace-hooks-unsupported"><h4 id="workspace-hooks-unsupported">清单里有、App 不跑的</h4><ul>{data.unsupported.map((item, index) => <li key={index}><code>{item.command || item.type}</code> —— {unsupportedReasons[item.why]}</li>)}</ul></section>}
    {data.unknownTools.length > 0 && <section className="workspace-hook-extra" aria-labelledby="workspace-hooks-unknown"><h4 id="workspace-hooks-unknown">认不出的工具名</h4><ul>{data.unknownTools.map(item => <li key={item.toolName}><code>{item.toolName}</code>（{messageTime(item.firstSeen)} 第一次见{item.windowName ? ` · ${item.windowName}` : ''}）—— 按工具挑的 Hook 在它上面不会响</li>)}</ul></section>}
  </>;
}

function manifestProblem(manifest) {
  if (manifest.status === 'missing') return <EmptyState>这个工作区没挂 Hook。在 <code>{hookManifestPath}</code> 写一份（写法和 Claude Code 的 Hook 一样）就挂上了。</EmptyState>;
  return <ErrorState as="div"><p>{manifest.line ? `清单读不了：第 ${manifest.line} 行不是合法的 JSON。` : `清单读不了：${manifest.error}`}</p><p>现在这个工作区一条 Hook 都没挂上（窗口照常开）。改好以后下次开窗生效。</p></ErrorState>;
}

export default function WorkspaceHooks({ client, workspaceId, deviceId, onOpenFile }) {
  const [data, setData] = useState(null), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setData(null); setFailed(false);
    const reader = createWorkspaceHooksReader(client, workspaceId);
    reader.subscribe(({ data, error }) => { if (error) setFailed(true); else if (data) setData(data); });
    void reader.read(); return reader.dispose;
  }, [client, workspaceId, attempt]);
  if (failed) return <div className="workspace-hooks"><ErrorState as="div">Hook 读不了，请检查连接后重试。</ErrorState><Button onClick={() => setAttempt(value => value + 1)}>重试</Button></div>;
  if (!data) return <div className="workspace-hooks"><LoadingState>正在读取 Hook…</LoadingState></div>;
  const ready = data.manifest.status === 'ready';
  return <div className="workspace-hooks">
    <header className="workspace-hook-head">
      <h3>Hook{ready && ` · ${data.entries.length} 条`}</h3>
      <p className="settings-note">清单：<code>{data.manifest.path}</code>　改了下次开窗生效</p>
      {onOpenFile && data.manifest.status !== 'missing' && <Button size="compact" onClick={() => onOpenFile({ deviceId, location: `workspace:${workspaceId}`, path: data.manifest.path })}>打开</Button>}
    </header>
    {ready ? <><HookTable data={data} /><HookExtras data={data} /></> : manifestProblem(data.manifest)}
    {data.journalProblems.length > 0 && <p className="settings-note">有 {new Set(data.journalProblems.map(item => item.windowId)).size} 扇窗口的记账读不了</p>}
  </div>;
}
