import React, { useState } from 'react';
import Button from './Button.jsx';
import Field from './Field.jsx';
import ModelSearch, { useModelSearch } from './ModelSearch.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { favoriteKey } from './brainFavoritesStore.js';
import { isComposing } from './imeComposition.js';
import { accountName } from './accountName.js';

export default function BrainFavoritePicker({ providers, loginProviders, favorites, disabled, onAdd, onRead, windowId }) {
  const [provider, setProvider] = useState(''), [account, setAccount] = useState(null), [model, setModel] = useState('');
  const selected = providers.find(row => row.provider === provider) || providers[0];
  const search = useModelSearch([], selected?.models || [], selected?.provider);
  if (!selected) return <p>没有可添加的模型，请先在登录中连接一个模型。</p>;
  const claude = selected.runner === 'claude';
  const accounts = claude ? [...(selected.defaultLoggedIn ? [{ id: '' }] : []), ...selected.accounts]
    .map(row => ({ id: row.id, name: `${accountName(loginProviders, { provider: selected.provider, account: row.id })}${row.subscriptionType ? ` · ${row.subscriptionType}` : ''}` })) : [];
  const chosenAccount = accounts.some(row => row.id === account) ? account : accounts[0]?.id;
  const brainFor = value => ({ runner: selected.runner, provider: selected.provider, model: value, ...(claude && chosenAccount ? { account: chosenAccount } : {}) });
  const exists = brain => favorites.some(row => favoriteKey(row.brain) === favoriteKey(brain));
  const manual = brainFor(model.trim()), manualExists = exists(manual);
  return <div className="favorite-picker">
    <Field as="select" id={`favorite-provider-${windowId}`} label="服务商" value={selected.provider} disabled={disabled} onChange={event => { setProvider(event.target.value); setAccount(null); setModel(''); }}>{providers.map(row => <option key={row.provider} value={row.provider}>{row.name}</option>)}</Field>
    {claude ? <>
      <Field as="select" id={`favorite-account-${windowId}`} label="Claude 账号" value={chosenAccount} disabled={disabled} onChange={event => setAccount(event.target.value)}>{accounts.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</Field>
      <Field id={`favorite-model-${windowId}`} label="型号" placeholder="例如 sonnet 或 opus" value={model} disabled={disabled} onChange={event => setModel(event.target.value)} onKeyDown={event => { if (event.key !== 'Enter') return; event.preventDefault(); event.stopPropagation(); if (!isComposing(event) && !disabled && model.trim() && !manualExists) return onAdd(manual); }} />
      <Button size="compact" disabled={disabled || !model.trim() || manualExists} onClick={() => onAdd(manual)}>{manualExists ? '已添加' : '添加这个型号'}</Button>
    </> : selected.modelsProblem ? <><ErrorState>读不到这家的型号清单，请重新读取后再试。</ErrorState><Button variant="ghost" size="compact" disabled={disabled} onClick={onRead}>重新读取型号</Button></> : selected.models.length ? <ModelSearch id={`favorite-search-${windowId}`} search={search} disabled={disabled}><div className="choice-options">{search.shown.map(item => {
      const brain = brainFor(item.id), added = exists(brain);
      return <Button key={item.id} variant="ghost" className="choice-option" disabled={disabled || added} onClick={() => onAdd(brain)}><span>{selected.name} · {item.name || item.id}</span>{added && <span className="favorite-added">已添加</span>}</Button>;
    })}</div></ModelSearch> : selected.runner === 'acp' ? <Button size="compact" disabled={disabled || manualExists} onClick={() => onAdd(manual)}>{manualExists ? '已添加' : `添加 ${selected.name}`}</Button> : <p>这家没有可添加的型号，请重新读取。</p>}
  </div>;
}
