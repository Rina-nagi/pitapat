import React, { useContext, useEffect, useState } from 'react';
import { CircleNotchIcon } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { TrashIcon } from '@phosphor-icons/react/dist/csr/Trash';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import HandoffModeSelector from './HandoffModeSelector.jsx';
import BrainFavoritePicker from './BrainFavoritePicker.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { loginCarryOptions } from './login-text.js';
import { CarryByRelay, canChooseCarry } from './canChooseLoginCarry.js';
import { favoriteKey } from './brainFavoritesStore.js';
import { accountName } from './accountName.js';
import Tooltip from './Tooltip.jsx';
import './brain-favorites.css';

function favoriteText(candidates, providers, brain) {
  const provider = candidates.find(row => row.provider === brain.provider);
  const model = brain.model ? provider?.models?.find(item => item.id === brain.model)?.name || brain.model : '默认模型';
  const source = [provider?.name || brain.provider, ...(provider?.accounts ? [accountName(providers, brain)] : [])].join(' · ');
  return { model, source, line: `${source} · ${model}` };
}

const accountCount = provider => provider.accounts ? provider.accounts.length + (provider.defaultLoggedIn ? 1 : 0) : 0;

export default function BrainFavorites({ state, providers, windowId, current, disabled }) {
  const [adding, setAdding] = useState(false), [awaitingKey, setAwaitingKey] = useState(null), [target, setTarget] = useState(null), [carry, setCarry] = useState('handoff');
  const relay = useContext(CarryByRelay);
  const locked = disabled || state.pending || state.reading;
  const selected = brain => favoriteKey(brain) === favoriteKey({ runner: current.runner, provider: current.provider, model: current.model, account: current.claudeAccount });
  useEffect(() => {
    if (!awaitingKey || state.error || !state.table?.favorites.some(row => favoriteKey(row.brain) === awaitingKey)) return;
    setAdding(false); setAwaitingKey(null);
  }, [awaitingKey, state.table, state.error]);
  const text = brain => favoriteText(state.table.candidates, providers, brain);
  const add = brain => { setAwaitingKey(favoriteKey(brain)); return state.add(brain); };
  const toggleAdding = () => { setAdding(!adding); setAwaitingKey(null); };
  const choose = brain => {
    if (locked) return;
    state.clearError();
    if (!relay && canChooseCarry(current, brain)) { setTarget(brain); setCarry('handoff'); setAdding(false); setAwaitingKey(null); }
    else return state.switchTo(brain);
  };
  return <section className="brain-favorites" aria-label="常用模型">
    <div className="choice-title choice-title-split"><span>常用模型</span><span>点了会换号或换服务商</span></div>
    {state.reading && <LoadingState>正在读取常用模型…</LoadingState>}
    {state.error && <><ErrorState>{state.error}</ErrorState><Button variant="ghost" size="compact" disabled={locked} onClick={state.read}>重新读取</Button></>}
    {target ? <>
      <p className="favorite-target">换成 {text(target).line}</p>
      <HandoffModeSelector id={`favorite-carry-${windowId}`} label="这段对话怎么接" options={loginCarryOptions} value={carry} disabled={locked} onChange={setCarry} />
      <div className="favorite-actions"><Button size="compact" disabled={locked} onClick={() => { setTarget(null); state.clearError(); }}>返回</Button><Button variant="primary" size="compact" busy={state.pending} disabled={disabled || state.reading} onClick={() => state.switchTo(target, carry)}>{state.pending && <CircleNotchIcon className="favorite-spinner" size={16} aria-hidden="true" />}更换模型</Button></div>
    </> : state.table && <>
      {!state.table.favorites.length && state.table.candidates.some(provider => accountCount(provider) > 1) && <EmptyState>把别的号的模型加进常用，就能在这里一键换号</EmptyState>}
      <div className="choice-options">{state.table.favorites.map(row => { const { model, source, line } = text(row.brain); return <div className="favorite-row" key={row.id}>
        <Tooltip text={line}><Button variant="ghost" className="choice-option" aria-pressed={selected(row.brain)} disabled={locked} onClick={() => choose(row.brain)}><span className="favorite-label"><span>{model}</span><small>{source}</small></span>{state.action === `switch:${favoriteKey(row.brain)}` && <CircleNotchIcon className="favorite-spinner" size={16} aria-hidden="true" />}{selected(row.brain) && <span className="choice-check" aria-label="当前模型">✓</span>}</Button></Tooltip>
        <IconButton size="compact" className="favorite-remove" aria-label={`删除常用模型 ${line}`} disabled={locked} onClick={() => state.remove(row.id)}><TrashIcon size={16} aria-hidden="true" /></IconButton>
      </div>; })}</div>
      <Button variant="ghost" size="compact" aria-expanded={adding} disabled={locked} onClick={toggleAdding}>添加常用模型</Button>
      {adding && <div className="favorite-candidates" aria-label="可添加的模型"><BrainFavoritePicker providers={state.table.candidates} loginProviders={providers} favorites={state.table.favorites} disabled={locked} onAdd={add} onRead={state.read} windowId={windowId} /></div>}
      {state.pending && <LoadingState><CircleNotchIcon className="favorite-spinner" size={16} aria-hidden="true" />正在处理…</LoadingState>}
    </>}
  </section>;
}
