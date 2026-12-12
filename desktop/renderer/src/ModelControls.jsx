import React, { useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { effortLevels } from '../../../kit/launch-options.mjs';
import ModelSelector from './ModelSelector.jsx';
import useOverlayDismiss, { restoreOverlayFocus } from './useOverlayDismiss.js';
import { useSubmit } from './useSubmit.js';
import Tooltip from './Tooltip.jsx';

export default function ModelControls({ client, runner, provider, providers, capabilities, model, effort, ready, onSave, onSaving, mobile = false, modelInputId = 'composer-model', windowId, currentWindow }) {
  const surface = useRef(null), trigger = useRef(null), returnFocus = useRef(false), mounted = useRef(false), request = useRef(0), noticeTimer = useRef(null);
  const [models, setModels] = useState([]), [open, setOpen] = useState(null), [notice, setNotice] = useState(''), [favoritesSaving, setFavoritesSaving] = useState(false);
  const { pending: saving, error, setError, run } = useSubmit({ errorText: ({ current, failure }) => current() ? failure?.message || '未能保存，请重试。' : null });
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; request.current++; clearTimeout(noticeTimer.current); };
  }, []);
  useEffect(() => { request.current++; }, [client, runner, provider]);
  const supported = capabilities?.modelSelection === true, levels = effortLevels(provider, models.find(item => item.id === model));
  useOverlayDismiss({ open: supported && open === 'effort' && levels.length > 0, surface, trigger, onClose: () => { returnFocus.current = false; setOpen(null); } });
  const locked = !ready || saving || favoritesSaving;
  useEffect(() => {
    if (open === 'effort' || locked || !returnFocus.current) return;
    returnFocus.current = false; restoreOverlayFocus(trigger.current);
  }, [open, locked]);
  const favoriteBusy = value => { setFavoritesSaving(value); onSaving?.(value); if (value) { clearTimeout(noticeTimer.current); setNotice(''); setError(''); } };
  const toggle = kind => {
    if (locked) return;
    if (open === kind) { setOpen(null); return; }
    setOpen(kind); setError('');
  };
  const saved = result => {
    clearTimeout(noticeTimer.current);
    setOpen(null); setNotice(result?.restart?.queued ? '已保存，等这一轮结束后生效。' : '已保存，下一轮对话生效。');
    noticeTimer.current = setTimeout(() => { setNotice(''); noticeTimer.current = null; }, 5000);
  };
  const save = values => {
    if (!ready || (capabilities?.modelRequired === true && values.model !== undefined && !values.model.trim())) return;
    const revision = request.current, connectionRevision = client?.revision();
    const current = () => !mobile || (revision === request.current && connectionRevision === client?.revision());
    return run(async () => {
      clearTimeout(noticeTimer.current); onSaving?.(true); setNotice('');
      try {
        const result = await onSave(values);
        if (mobile && values.model !== undefined && typeof result?.model !== 'string' && result?.model !== null) throw new Error('没有收到模型回执，请刷新后确认。');
        if (mobile && values.effort !== undefined && typeof result?.effort !== 'string') throw new Error('没有收到档位回执，请刷新后确认。');
        return result;
      } catch (failure) { throw { current, failure }; }
      finally { if (mounted.current) onSaving?.(false); }
    }, { onSuccess: result => {
      if (!current()) return;
      saved(result);
    } });
  };
  const chooseEffort = id => { returnFocus.current = true; return save({ effort: id }); };
  if (!supported) return null;
  return <div className={mobile ? 'selection-menus mobile-model-controls' : 'selection-menus'}>
    <ModelSelector mobile={mobile} client={client} provider={provider} providers={providers} capabilities={capabilities} model={model} open={open === 'model'} onOpenChange={value => value ? toggle('model') : setOpen(null)} onSelect={value => save({ model: value })} disabled={locked} modelInputId={modelInputId} windowId={windowId} currentWindow={currentWindow} onFavoritesBusy={favoriteBusy} onFavoriteSwitched={saved} onModelsChange={setModels} />
    {levels.length > 0 && <div className="choice-selector effort">
      <Tooltip text={effort || '默认档位'}><button ref={trigger} type="button" data-choice="effort" className="choice-trigger" aria-label="选择推理档位" aria-expanded={open === 'effort'} disabled={locked} onClick={() => toggle('effort')}><span>{effort || '默认'}</span><svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true"><path d="m5 7 5 5 5-5" /></svg></button></Tooltip>
      {open === 'effort' && <div ref={surface} className="choice-popover" role="dialog" aria-label="推理档位列表">
        <div className="choice-title">推理档位</div>
        <div className="choice-options">{['', ...levels].map(id => <button key={id} type="button" className="choice-option" aria-pressed={(effort || '') === id} disabled={locked} onClick={() => chooseEffort(id)}><span>{id || '默认'}</span>{(effort || '') === id && <span className="choice-check">✓</span>}</button>)}</div>
      </div>}
    </div>}
    {(saving || error || notice) && <div className="model-save-status">{saving ? <LoadingState as="span">正在保存…</LoadingState> : error ? <ErrorState as="span">{error}</ErrorState> : <span role="status">{notice}</span>}</div>}
  </div>;
}
