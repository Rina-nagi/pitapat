import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import Switch from './Switch.jsx';
import IconButton from './IconButton.jsx';
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix';
import { selectableMembers } from './mentions.js';
import { holdComposingEnter } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';
import Tooltip from './Tooltip.jsx';
import { useKnownSides } from './sideDirectory.js';

export default function GroupInterjectionDialog({ api, group, name, profile, agents = {}, sideDirectory, messages = [] }) {
  const [open, setOpen] = useState(false), [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(null), [readError, setReadError] = useState('');
  const [senders, setSenders] = useState([]), [enabled, setEnabled] = useState(false), [minutes, setMinutes] = useState('');
  const request = useRef(null), opener = useRef(null), input = useRef(null);
  const { pending: saving, error: saveError, setError: setSaveError, run } = useSubmit({
    errorText: ({ ticket, cause }) => request.current === ticket ? `保存失败：${cause?.message || '请稍后重试。'}` : null,
  });
  useEffect(() => {
    if (!open) return;
    const ticket = {};
    request.current = ticket;
    setLoaded(null); setReadError(''); setSaveError(null);
    Promise.resolve().then(() => api('/api/home-group/settings', { cache: 'no-store' })).then(data => {
      if (request.current !== ticket) return;
      const settings = data.groups[group];
      setLoaded(settings);
      setSenders(settings.senders.filter(sender => sender !== 'system'));
      setEnabled(settings.fallbackMinutes !== null);
      setMinutes(String(settings.fallbackMinutes ?? 10));
    }).catch(error => {
      if (request.current === ticket) setReadError(error.message || '请稍后重试。');
    });
    return () => { if (request.current === ticket) request.current = null; };
  }, [open, attempt, api, group]);
  useKnownSides(group === 'app' ? sideDirectory : null, loaded?.senders);
  const candidates = new Map();
  if (group === 'app') {
    candidates.set('human', profile?.name || '你');
    for (const [id, agent] of selectableMembers(agents)) candidates.set(id, agent.displayName || id);
  } else {
    for (const message of messages) if (message.sender) candidates.set(message.sender, message.displayName || message.sender);
  }
  for (const id of loaded?.senders || []) if (!candidates.has(id) && !(group === 'app' && agents[id]?.side?.collected === true)) candidates.set(id, id);
  candidates.delete('system');
  const minuteError = enabled && (!/^\d+$/.test(minutes.trim()) || !Number.isSafeInteger(Number(minutes)) || Number(minutes) <= 0) ? '请输入大于 0 的整数分钟数。' : '';
  const close = () => { if (!saving) setOpen(false); };
  const save = event => {
    event.preventDefault();
    if (!loaded || saving) return;
    if (minuteError) { input.current?.focus(); return; }
    const ticket = request.current;
    return run(async () => {
      try { await api('/api/home-group/settings', { method: 'PUT', body: { group, senders, fallbackMinutes: enabled ? Number(minutes) : null } }); }
      catch (cause) { throw { ticket, cause }; }
    }, { onSuccess: () => { if (request.current === ticket) setOpen(false); } });
  };
  return <>
    <Tooltip text="插话设置"><IconButton ref={opener} className="group-interjection-entry" aria-label={`${name}插话设置`} aria-haspopup="dialog" onClick={() => { setLoaded(null); setReadError(''); setOpen(true); }}><GearSixIcon size={16} weight="light" /></IconButton></Tooltip>
    {open && <Dialog className="group-interjection-dialog" title={`${name} · 插话设置`} titleId={`group-interjection-${group}-title`} closeLabel="关闭插话设置" closeDisabled={saving} onCloseRequest={close} returnFocusRef={opener} onSubmit={save} actions={<><Button disabled={saving} onClick={close}>取消</Button>{loaded && <Button variant="primary" type="submit" busy={saving}>{saving ? '正在保存…' : '保存'}</Button>}</>}>
      <p className="ui-dialog-description">名单里的人在小机干活时能当场插话，别人等满兜底分钟数；系统消息走兜底。</p>
      {!loaded ? readError ? <div className="group-interjection-retry"><ErrorState>读取失败：{readError}</ErrorState><Button onClick={() => { setReadError(''); setAttempt(value => value + 1); }}>重试</Button></div> : <LoadingState>正在读取插话设置…</LoadingState> : <>
        <fieldset className="group-interjection-senders" disabled={saving}><legend>谁的消息可以直接插话</legend>{[...candidates].map(([id, label]) => <label key={id}><input type="checkbox" value={id} checked={senders.includes(id)} onChange={event => setSenders(current => event.target.checked ? [...current, id] : current.filter(sender => sender !== id))} /><span>{label}</span></label>)}{!candidates.size && <EmptyState>还没有可选的发送者，群里有人说话后再来看看。</EmptyState>}</fieldset>
        <div className="group-interjection-fallback"><span id={`group-interjection-${group}-fallback`}>等满时间也能插话</span><Switch aria-labelledby={`group-interjection-${group}-fallback`} aria-checked={enabled} disabled={saving} onClick={() => setEnabled(value => !value)} /></div>
        {enabled ? <Field ref={input} id={`group-interjection-${group}-minutes`} label="兜底分钟数" inputMode="numeric" value={minutes} disabled={saving} error={minuteError} onChange={event => setMinutes(event.target.value)} onKeyDown={holdComposingEnter} /> : <p className="ui-dialog-description">兜底已关闭，名单外和系统消息按普通队列等待。</p>}
        {saveError && <ErrorState>{saveError}</ErrorState>}
      </>}
    </Dialog>}
  </>;
}
