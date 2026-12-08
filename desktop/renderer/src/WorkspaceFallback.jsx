import React, { useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import { brainLabel } from './brainLabel.js';
import { providerRunner } from './providerRunner.js';
import { localResetTime } from './localResetTime.js';
import { createWorkspaceFallbackReader } from './workspaceFallbackReader.js';
import { useSubmitEach } from './useSubmit.js';
import { effortLevels, providerUsesPoints } from '../../../kit/launch-options.mjs';
import { pointsText } from './login-text.js';
import { useKnownSides } from './sideDirectory.js';
import './profile.css';

const states = { switching: '排着，还没换成', away: '已换过去', failed: '没换成', returning: '换回中', collected: '收起了，接回再换' };
const failureReasons = {
  cybersecurity_hold: '窗口因安全问题停着，等人处理', session_rejected_hold: '会话被模型拒了，要换会话', unsupported: '这个模型接不了交接',
  collected: '副窗已经收起', removed: '窗口已经删除', unknown_agent: '这个窗口已不在名册里',
  invalid_mouse_config: '模型配置无效', invalid_roster: '窗口名册配置冲突', same_brain: '已经是这个模型',
  roster_out_of_sync: '窗口名册暂时不同步', roster_update_failed: '窗口名册暂时写不进去',
  seat_not_local: '不是本机窗口', forge_failed: '新会话没建成', adopt_failed: '新会话没接上',
  switch_failed: '新会话没切过去', agent_busy: '窗口还在忙', unrestorable: '换过去就没法原样换回，所以没换',
  workspace_wake_memory_unsupported: '这个模型读不了工作区的开窗记忆', failed: '这次没有换成',
};

export default function WorkspaceFallback({ workspace, client, windowNames, sideDirectory, disabled, onSavingChange }) {
  const [data, setData] = useState(null), [providers, setProviders] = useState(null);
  useKnownSides(sideDirectory, data?.swaps.flatMap(swap => swap.windows.map(item => item.agent)));
  const [error, setError] = useState(''), [catalogError, setCatalogError] = useState(''), [receipt, setReceipt] = useState('');
  const [choosing, setChoosing] = useState(false), [draft, setDraft] = useState({ provider: '', model: '', account: '', effort: '' });
  const [at, setAt] = useState('95'), [allowMetered, setAllowMetered] = useState(false), [loadingCatalog, setLoadingCatalog] = useState(false);
  const scope = useRef(null), { isPending, run } = useSubmitEach(), saving = isPending('fallback');
  const route = `/api/main-agent/workspaces/${encodeURIComponent(workspace.id)}/fallback`;
  const reload = () => scope.current?.reload();
  const readCatalog = () => { setAllowMetered(false); return scope.current?.catalog(); };
  useEffect(() => {
    const reader = createWorkspaceFallbackReader(client, route);
    scope.current = reader;
    let applied;
    reader.subscribeConfig(({ config, error, refreshed }) => {
      setData(config); setError(error);
      if (refreshed && refreshed !== applied) { applied = refreshed; setAt(String(config.fallback?.at ?? 95)); }
    });
    reader.subscribeCatalog(({ providers, loading, error }) => { setProviders(providers); setLoadingCatalog(loading); setCatalogError(error); });
    setData(null); setProviders(null); setChoosing(false); setReceipt('');
    void reload(); void readCatalog();
    return () => { scope.current = null; reader.dispose(); };
  }, [client, route]);
  const brain = choosing ? { runner: providerRunner(draft.provider), provider: draft.provider, model: draft.model.trim(), ...(draft.account ? { account: draft.account } : {}), ...(draft.effort ? { effort: draft.effort } : {}) } : data?.fallback?.brain;
  const provider = providers?.find(item => item.id === brain?.provider);
  const model = provider?.models.find(item => item.id === draft.model);
  const levels = provider?.id === 'claude' ? effortLevels('claude') : model?.thinkingLevels || [];
  const metered = provider && provider.billing !== 'subscription';
  const thresholdValid = Number.isInteger(Number(at)) && Number(at) >= 1 && Number(at) <= 100;
  const choiceValid = !!provider?.loggedIn && !!brain?.model && (!choosing || (provider.id === 'claude' ? (draft.account ? provider.accounts?.some(item => item.id === draft.account && item.loggedIn) : !!provider.defaultLoggedIn) : !!model) && (!draft.effort || levels.includes(draft.effort)));
  const blocked = disabled || saving;
  const canSave = !!data && !!providers && !loadingCatalog && choiceValid && thresholdValid && (!metered || allowMetered) && (choosing || Number(at) !== data.fallback?.at);
  const change = patch => { setDraft(current => ({ ...current, ...patch })); setAllowMetered(false); setReceipt(''); };
  const choose = () => {
    setDraft(data.fallback ? { provider: data.fallback.brain.provider, model: data.fallback.brain.model, account: data.fallback.brain.account || '', effort: data.fallback.brain.effort || '' } : { provider: '', model: '', account: '', effort: '' });
    setAt(String(data.fallback?.at ?? 95)); setChoosing(true); setAllowMetered(false); setError(''); setReceipt('');
  };
  const save = clear => {
    const reader = scope.current, revision = client.revision?.();
    if (!reader || disabled || isPending('fallback') || (!clear && !canSave) || !onSavingChange(true)) return;
    const current = () => scope.current === reader && revision === client.revision?.();
    return run('fallback', async () => {
      setError(''); setReceipt('');
      const result = await client.api(route, { method: 'PUT', body: clear ? { clear: true } : { brain, at: Number(at), ...(metered && allowMetered ? { allow_metered: true } : {}) } });
      if (!current()) return;
      reader.updateFallback(result.fallback); setChoosing(false); setAllowMetered(false);
      return reader.reload('设置已保存，但重新读取失败：');
    }, { onSuccess: loaded => { if (loaded && current()) setReceipt(clear ? '备用模型设置已清除' : '当前设置已保存'); },
      onError: failure => { if (current()) setError(failure.message); } }).finally(() => onSavingChange(false));
  };
  const providerChoice = item => <label className="fallback-provider" key={item.id}><input type="radio" name="fallback-provider" value={item.id} checked={draft.provider === item.id} disabled={blocked || loadingCatalog || !item.loggedIn} onChange={() => change({ provider: item.id, model: '', account: '', effort: '' })} /><span>{item.name || item.id}</span><small>{!item.loggedIn ? '未登录 · 暂不可选' : item.billing === 'subscription' ? '订阅' : item.billing === 'metered' ? '按量' : '计费不明'}</small></label>;
  return <section className="workspace-fallback" onKeyDown={event => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') event.preventDefault(); }}>
    <h3>备用模型</h3><p className="settings-note">额度到线时，不在备用账号的窗口改用备用模型，重置后换回；已在备用账号的窗口写交接后停到重置。</p>
    {!data ? <>{!error && <LoadingState>正在读取备用模型设置…</LoadingState>}{error && <Button size="compact" disabled={blocked} onClick={reload}>重新读取</Button>}</> : <>
      {!choosing && (data.fallback ? <><div className="fallback-model-row"><span>{brainLabel(data.fallback.brain, providers)}</span><Button size="compact" disabled={blocked} onClick={choose}>更换模型</Button><Button size="compact" variant="ghost" disabled={blocked} onClick={() => save(true)}>清除设置</Button></div><div className="fallback-threshold"><label htmlFor="fallback-at">额度用到</label><Field id="fallback-at" type="number" min="1" max="100" step="1" value={at} disabled={blocked} onChange={event => { setAt(event.target.value); setReceipt(''); }} /><span>% 时换用</span><Button size="compact" disabled={blocked || !canSave} busy={saving} onClick={() => save(false)}>保存阈值</Button></div></> : <><div className="fallback-model-row"><span>还没设置备用模型</span><Button size="compact" disabled={blocked} onClick={choose}>设置备用模型</Button></div><p className="settings-note">没设就不会自动换。</p></>)}
      {choosing && <div className="fallback-picker"><div className="fallback-model-row"><h3>选择备用模型</h3><Button size="compact" variant="ghost" disabled={blocked || loadingCatalog} onClick={readCatalog}>刷新列表</Button></div>
        {providers?.filter(item => item.loggedIn).map(providerChoice)}
        {providers?.some(item => !item.loggedIn) && <details className="fallback-offline"><summary>未登录</summary>{providers.filter(item => !item.loggedIn).map(providerChoice)}</details>}
        <p className="settings-note">未登录的先到 Dashboard → Login 完成登录，再回来刷新列表。</p>
        {provider && <div className="fallback-fields">{provider.id === 'claude' ? <><Field as="select" id="fallback-account" label="Claude 账号" value={draft.account} disabled={blocked || loadingCatalog} onChange={event => change({ account: event.target.value })}><option value="" disabled={!provider.defaultLoggedIn}>默认号 · {provider.defaultLoggedIn ? '已登录' : '未登录'}</option>{provider.accounts.map(item => <option key={item.id} value={item.id} disabled={!item.loggedIn}>{item.id}{item.subscriptionType ? ` · ${item.subscriptionType}` : ''} · {item.loggedIn ? '已登录' : '未登录'}</option>)}</Field><Field id="fallback-model" label="型号" value={draft.model} placeholder="claude-sonnet-4-6[1m]" required hint="必填模型标识，支持 [1m]。" disabled={blocked || loadingCatalog} onChange={event => change({ model: event.target.value })} /></> : <Field as="select" id="fallback-model" label="型号" value={draft.model} disabled={blocked || loadingCatalog || !provider.loggedIn} hint={provider.modelsProblem ? '型号读不到，请刷新列表。' : '只从这家服务商返回的型号里选。'} onChange={event => change({ model: event.target.value, effort: '' })}><option value="">请选择型号</option>{provider.models.map(item => <option key={item.id} value={item.id}>{item.name || item.id}{item.name && item.name !== item.id ? ` · ${item.id}` : ''}</option>)}</Field>}
          <Field as="select" id="fallback-effort" label="推理档位" value={draft.effort} disabled={blocked || loadingCatalog} onChange={event => setDraft(current => ({ ...current, effort: event.target.value }))}><option value="">服务商默认</option>{levels.map(level => <option key={level} value={level}>{level}</option>)}</Field>
          <Field id="fallback-at" label="切换用量线（%）" type="number" min="1" max="100" step="1" value={at} hint="1–100% 的整数，默认95%。" disabled={blocked} onChange={event => setAt(event.target.value)} />
        </div>}
      </div>}
      {metered && <div className="fallback-billing"><p className="settings-note">{providerUsesPoints(provider.id) ? pointsText(provider.id).fallback : <>这个模型{provider.billing === 'unknown' ? '计费不明，可能' : '按量计费，自动换用后会'}产生额外费用。</>}</p><label className="fallback-billing-confirm"><input type="checkbox" checked={allowMetered} disabled={blocked || loadingCatalog} onChange={event => setAllowMetered(event.target.checked)} /><span>{providerUsesPoints(provider.id) ? pointsText(provider.id).fallbackConsent : '我同意自动换用这个模型时按量付费。'}</span></label></div>}
      {choosing && <div className="fallback-actions"><Button size="compact" variant="primary" busy={saving} disabled={blocked || !canSave} onClick={() => save(false)}>保存备用模型</Button><Button size="compact" variant="ghost" disabled={blocked} onClick={() => { setChoosing(false); setAt(String(data.fallback?.at ?? 95)); setAllowMetered(false); }}>取消选择</Button><span className="settings-note">这里只保存备用配置，不新建窗口。</span></div>}
      {data.swaps.length > 0 && <div className="fallback-swaps"><h3>当前换用记录</h3>{data.swaps.map(swap => <section key={`${swap.provider}:${swap.resetsAt}`}><p>{providers?.find(item => item.id === swap.provider)?.name || swap.provider} 到线 → {brainLabel(swap.fallback, providers)}</p><p className="settings-note">约 {localResetTime(swap.resetsAt)} 换回</p><ul>{swap.windows.map(item => <li key={item.agent} data-swap-window={item.agent}><span>{windowNames?.[item.agent] || '这个窗口已不在名册里'}</span>{item.state === 'failed' ? <ErrorState as="span">{states[item.state]}：{failureReasons[item.reason] || '这次没有换成，详情已记在后台日志'}</ErrorState> : <span>{states[item.state]}</span>}</li>)}</ul></section>)}</div>}
    </>}
    {loadingCatalog && <LoadingState>正在读取模型清单…</LoadingState>}
    {catalogError && <><ErrorState>{catalogError}</ErrorState><Button size="compact" disabled={blocked || loadingCatalog} onClick={readCatalog}>重新读取模型清单</Button></>}
    {error && <ErrorState>{error}</ErrorState>}{receipt && <p className="settings-note" role="status">{receipt}</p>}
  </section>;
}
