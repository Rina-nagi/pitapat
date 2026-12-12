import { ErrorState, LoadingState } from './StatusMessage.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { createModelListStore, emptyModelList } from './modelListStore.js';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { isComposing } from './imeComposition.js';
import useOverlayDismiss, { restoreOverlayFocus } from './useOverlayDismiss.js';
import BrainFavorites from './BrainFavorites.jsx';
import ModelSearch, { useModelSearch } from './ModelSearch.jsx';
import useBrainFavorites from './useBrainFavorites.js';
import { modelSuppliers } from './modelSuppliers.js';
import { knownAccountName } from './accountName.js';
import Tooltip from './Tooltip.jsx';
import { providerRunner } from '../../../kit/launch-options.mjs';

export default function ModelSelector({ mobile, client, provider, providers, capabilities, model, open, onOpenChange, onSelect, disabled, modelInputId, windowId, currentWindow, onFavoritesBusy, onFavoriteSwitched, onModelsChange }) {
  const surface = useRef(null), trigger = useRef(null), modelReader = useRef(null), returnFocus = useRef(false);
  const [draft, setDraft] = useState(''), [supplier, setSupplier] = useState(null);
  const [{ models, loading, listError }, setList] = useState(emptyModelList);
  const revision = client?.revision();
  const favoritesEnabled = !mobile && windowId && currentWindow?.transport === 'local' && client?.device()?.kind === 'local' && capabilities?.modelSelection === true;
  const account = favoritesEnabled && knownAccountName(providers, { provider, account: currentWindow.claudeAccount });
  const favorites = useBrainFavorites({ client, windowId, enabled: favoritesEnabled, open, onBusy: onFavoritesBusy, onSwitched: result => { returnFocus.current = true; if (result?.via === 'settings') onFavoriteSwitched(result); else onOpenChange(false); } });
  useEffect(() => {
    const store = createModelListStore(client, provider);
    modelReader.current = store;
    const publish = state => { setList(state); onModelsChange?.(state.models); };
    publish(store.snapshot()); store.subscribe(publish);
    if (onModelsChange && providerRunner(provider) === 'acp') void store.read();
    return () => { modelReader.current = null; store.dispose(); };
  }, [client, provider, revision, onModelsChange]);
  useEffect(() => {
    if (open || disabled || !returnFocus.current) return;
    returnFocus.current = false; restoreOverlayFocus(trigger.current);
  }, [open, disabled]);
  useOverlayDismiss({ open, surface, trigger, onClose: () => { returnFocus.current = false; onOpenChange(false); } });
  const toggle = async () => {
    if (disabled) return;
    onOpenChange(!open);
    if (open) return;
    setDraft(model || ''); setSupplier(null);
    await modelReader.current?.read();
  };
  const groups = mobile ? [] : modelSuppliers(models);
  const selected = groups.find(group => group.id === supplier)
    || groups.find(group => group.models.some(item => item.id === model)) || groups[0];
  const search = useModelSearch(capabilities?.modelRequired === false && client && !listError ? [{ id: '', name: '默认模型' }] : [], selected ? selected.models : models, selected?.id);
  const choose = value => { returnFocus.current = true; return onSelect(value); };
  const submit = () => !disabled && (capabilities?.modelRequired !== true || draft.trim()) && choose(draft.trim());
  return <div className="choice-selector model">
    <Tooltip text={model || '默认模型'}><Button ref={trigger} variant="ghost" size="compact" data-choice="model" className="choice-trigger" aria-label="选择模型" aria-expanded={open} disabled={disabled} onClick={toggle}><span>{model || '默认模型'}</span><svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true"><path d="m5 7 5 5 5-5" /></svg></Button></Tooltip>
    {open && <div ref={surface} className="choice-popover" role="dialog" aria-label="模型列表">
      {favoritesEnabled && <BrainFavorites key={`${windowId}:${revision}`} state={favorites} providers={providers} windowId={windowId} current={currentWindow} disabled={disabled} />}
      {favoritesEnabled ? <div className="choice-title choice-title-split"><span>只换型号</span>{account && <span>号不变：{account}</span>}</div>
        : <div className="choice-title">选择模型</div>}
      {!!groups.length && <Field as="select" id={`${modelInputId}-supplier`} label="供应商" value={selected.id} disabled={disabled} onChange={event => setSupplier(event.target.value)}>{groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</Field>}
      <ModelSearch id={`${modelInputId}-search`} search={search} disabled={disabled}><div className="choice-options">{search.shown.map(item => <Button key={item.id} variant="ghost" className="choice-option" aria-pressed={(model || '') === item.id} disabled={disabled} onClick={() => choose(item.id)}><span>{item.name || item.id}</span>{(model || '') === item.id && <span className="choice-check">✓</span>}</Button>)}</div></ModelSearch>
      <div className="model-custom">
        {loading && <LoadingState>正在读取模型…</LoadingState>}{listError && <ErrorState>{listError}</ErrorState>}
        <label htmlFor={modelInputId}>自定义模型</label>
        <Field id={modelInputId} value={draft} placeholder="输入模型名称" disabled={disabled} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && !event.altKey && !isComposing(event) && event.key.toLowerCase() === 'a') { event.preventDefault(); event.currentTarget.select(); }
          if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); if (!isComposing(event)) return submit(); }
        }} />
        <Button disabled={disabled || (capabilities?.modelRequired === true && !draft.trim())} onClick={submit}>保存型号</Button>
      </div>
    </div>}
  </div>;
}
