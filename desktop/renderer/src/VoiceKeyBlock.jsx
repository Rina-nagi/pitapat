import React, { useState } from 'react';
import Button from './Button.jsx';
import Field from './Field.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { holdComposingEnter } from './imeComposition.js';
import { voiceProviderRoute as providerRoute } from './voiceSettingsReader.js';

function deleteEffects(settings, id) {
  return [settings.stt === id && '转文字换回本机', settings.tts === id && '打电话念不出声'].filter(Boolean);
}

function Saved({ onReplace, onDelete, disabled }) {
  return <div className="voice-line">
    <span className="voice-ok">✓ 已填</span>
    <Button size="compact" disabled={disabled} onClick={onReplace}>更换</Button>
    <span className="voice-danger"><Button variant="danger" size="compact" disabled={disabled} onClick={onDelete}>删除</Button></span>
  </div>;
}

function Regions({ provider, region, disabled, onPick }) {
  return <SegmentedControl aria-label={`${provider.name} 账号是${provider.regions.map(item => item.name).join('还是')}`}>
    {provider.regions.map(item => <Button key={item.id} size="compact" aria-pressed={item.id === region} disabled={disabled} onClick={() => onPick(item)}>{item.name}</Button>)}
  </SegmentedControl>;
}

export default function VoiceKeyBlock({ id, provider, section }) {
  const { settings, write, adopt, isPending, locked, error, setError } = section;
  const [draft, setDraft] = useState(''), [replacing, setReplacing] = useState(false);
  const [regionPick, setRegionPick] = useState(null), [confirm, setConfirm] = useState(false);
  const region = regionPick ?? provider.region;
  const hasKey = provider.regions ? provider.regions.some(item => item.id === region && item.hasKey) : provider.hasKey;
  const saving = isPending('save'), fieldId = `${id}-${provider.id}-key`;
  const settle = () => { setDraft(''); setReplacing(false); setRegionPick(null); };
  const save = () => write('save', async scope => adopt(await scope.request(`${providerRoute(provider.id)}/key`,
    { method: 'PUT', body: { apiKey: draft.trim(), ...(provider.regions ? { region } : {}) } }), scope), settle);
  const pickRegion = target => {
    setError(''); setDraft('');
    if (target.id === provider.region || !target.hasKey) { setRegionPick(target.id === provider.region ? null : target.id); return; }
    write('region', async scope => adopt(await scope.request(providerRoute(provider.id), { method: 'PUT', body: { region: target.id } }), scope), settle);
  };
  const remove = () => write('delete', scope => scope.request(`${providerRoute(provider.id)}/key${provider.regions ? `?region=${encodeURIComponent(region)}` : ''}`,
    { method: 'DELETE' }), () => { setConfirm(false); settle(); });
  const closeConfirm = () => { if (!isPending('delete')) { setConfirm(false); setError(''); } };
  const cancel = () => { setReplacing(false); setDraft(''); setError(''); };
  return <div className="voice-block">
    <h3>{provider.name} key</h3>
    {provider.regions && <Regions provider={provider} region={region} disabled={locked} onPick={pickRegion} />}
    {hasKey && !replacing ? <Saved disabled={locked} onReplace={() => { setError(''); setReplacing(true); }} onDelete={() => { setError(''); setConfirm(true); }} />
      : <form className="voice-key-form" onSubmit={event => { event.preventDefault(); if (draft.trim() && !locked) void save(); }} onKeyDown={holdComposingEnter}>
        <Field id={fieldId} aria-label={`${provider.name} key`} type="password" autoComplete="off" spellCheck={false} autoCapitalize="none"
          placeholder={replacing ? '新的 key' : undefined} value={draft} disabled={saving} error={confirm ? '' : error}
          onChange={event => { if (!saving) setDraft(event.target.value); }} />
        <Button type="submit" variant="primary" size="compact" busy={saving} disabled={!draft.trim() || locked}>保存</Button>
        {replacing && <Button size="compact" disabled={saving} onClick={cancel}>取消</Button>}
      </form>}
    {saving && <LoadingState>正在验证 key…</LoadingState>}
    {hasKey && !replacing && error && !confirm && <ErrorState>{error}</ErrorState>}
    {confirm && <ConfirmDialog title={`删除 ${provider.name} key？`} titleId={`${fieldId}-delete`} confirmLabel={isPending('delete') ? '正在删除…' : '删除 key'}
      confirmDisabled={isPending('delete')} cancelDisabled={isPending('delete')} onCloseRequest={closeConfirm} onConfirm={remove}>
      <p>删除后{deleteEffects(settings, provider.id).join('，')}。</p>
      {error && <ErrorState>{error}</ErrorState>}
    </ConfirmDialog>}
  </div>;
}
