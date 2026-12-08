import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { ErrorState } from './StatusMessage.jsx';
import DeviceLinkLeaveDialog from './DeviceLinkLeaveDialog.jsx';
import './device-link.css';
import { holdComposingEnter } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';
import openableMainWindow from './openableMainWindow.js';

export default function DeviceLinkForm({ bridge, devices, source, deviceClient, initialStatus, onOpenMain, onOpenCopy, onClose }) {
  const [name, setName] = useState(() => source.devices().find(device => device.kind === 'local')?.name || '');
  const [code, setCode] = useState(''), [result, setResult] = useState(null), [recovery, setRecovery] = useState(!!initialStatus?.address), [uncertain, setUncertain] = useState(false), [leaving, setLeaving] = useState(false), [progress, setProgress] = useState(null);
  const promptedCopyRef = useRef(false);
  const { pending: busy, error, setError, run } = useSubmit({ errorText: value => value?.status ? '没能读取主设备的主 agent，请检查连接后再试。' : value?.message || '没能打开主 agent，请从侧栏重试。' });
  useEffect(() => {
    if (!busy || progress === null) return;
    let active = true, timer;
    const poll = async () => {
      try {
        const reply = await bridge.getDeviceLink();
        if (active && reply?.ok && ['join', 'retry'].includes(reply.value.operation)) setProgress(reply.value.completedSteps);
      } catch {}
      if (active) timer = setTimeout(poll, 300);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [busy, bridge, progress !== null]);
  const close = () => { if (!busy) { setCode(''); onClose(); } };
  const leave = () => { if (!busy) setLeaving(true); };
  const perform = (action, completedSteps) => run(async () => {
    setProgress(completedSteps);
    try { return { reply: await action() }; }
    catch { return { unavailable: true }; }
  }, { onSuccess: ({ reply, unavailable }) => {
    setProgress(null);
    if (unavailable) {
      setError('暂时拿不到关联结果，请先检查连接状态，不要重复使用关联码。'); setUncertain(true);
    } else if (!reply?.ok) {
      const failure = reply?.error;
      setError(failure?.message || '暂时拿不到关联结果，请先检查连接状态。');
      setRecovery(['not_connected', 'restart_failed'].includes(failure?.code));
      setUncertain(['local_backend_unavailable', 'ipc_unavailable'].includes(failure?.code) || !failure);
    } else {
      setCode(''); setRecovery(false); setUncertain(false); setResult(reply.value);
      if (!promptedCopyRef.current && onOpenCopy) {
        promptedCopyRef.current = true;
        onOpenCopy({ trigger: 'joined', peerName: reply.value?.mainName || '' });
      }
    }
  } });
  const check = () => run(async () => {
    let reply;
    try { reply = await bridge.getDeviceLink(); } catch {}
    if (!reply?.ok || !reply.value) return { message: reply?.error?.message || '还不能确认关联状态，请稍后再检查。' };
    if (reply.value.operation) return { message: '关联操作还在进行，请稍后检查结果，不要重复提交。' };
    return { recovery: reply.value.address !== null };
  }, { onSuccess: status => {
    if (status.message) { setError(status.message); return; }
    setUncertain(false); setRecovery(status.recovery);
    setError(status.recovery ? '本机已有这次关联的设置；请重试连接，或退出这次连接。' : '这台还没有关联设置。可以保留原输入重新提交。');
  } });
  const openMain = () => run(async () => {
    const main = source.devices().find(device => device.kind === 'link' && device.role === 'main');
    if (!main || main.state !== 'ready') throw Error('主设备的窗口清单还没连好，请稍后再试；本机的鼠仍可继续。');
    return { id: main.id, windowId: await openableMainWindow(deviceClient(main.id)) };
  }, { onSuccess: ({ id, windowId }) => onOpenMain(id, windowId) });
  const revoked = devices.some(device => device.kind === 'link' && device.role === 'main' && device.reason === 'revoked');
  if (leaving) return <DeviceLinkLeaveDialog bridge={bridge} mainName={result?.mainName} onClose={() => setLeaving(false)} onDone={close} />;
  return <Dialog title={revoked ? '主设备已取消这台的关联' : result ? '已关联到主设备' : busy ? '正在关联…' : recovery ? '还没接上主设备' : '关联到主设备'} titleId="device-link-join-title" className="device-link-dialog" closeLabel={busy ? undefined : '关闭关联表单'} closeDisabled={busy} onCloseRequest={close} onSubmit={event => { event.preventDefault(); if (!revoked && !recovery && !uncertain && code.trim() && name.trim()) return perform(() => bridge.joinDeviceLink(code.trim(), name.trim()), 0); }} actions={revoked ? <><Button disabled={busy} onClick={leave}>退出连接，清除本机旧设置</Button><Button variant="ghost" disabled={busy} onClick={close}>关闭</Button></> : result ? <><Button variant="primary" busy={busy} onClick={openMain}>去私聊主 agent</Button><Button disabled={busy} onClick={leave}>退出连接</Button><Button variant="ghost" disabled={busy} onClick={close}>关闭</Button></> : busy ? <Button busy disabled>正在关联…</Button> : recovery ? <><Button variant="primary" onClick={() => perform(() => bridge.retryDeviceLink(), 2)}>重试连接</Button><Button onClick={leave}>退出这次连接</Button><Button variant="ghost" onClick={close}>稍后处理</Button></> : uncertain ? <><Button variant="primary" onClick={check}>检查连接状态</Button><Button variant="ghost" onClick={close}>稍后处理</Button></> : <><Button variant="primary" type="submit" disabled={!code.trim() || !name.trim()}>关联并重起这台后台</Button><Button variant="ghost" onClick={close}>取消</Button></>}>
    {revoked ? <><p>主设备的群、看板和窗口现在不能从这里继续用了。本机的鼠和文件仍能照常使用。</p><p>要重新关联，请先退出连接，再由主设备重出关联码。不会拿旧钥匙重试。</p></> : result ? <><p>已关联到主设备{result.mainName ? `「${result.mainName}」` : ''}。</p><p>{result.memberOffer?.message || '连接已接上；主设备是否已看见这台，请查看那边的设备清单。'}</p><p className="device-link-note">主设备的群、看板和记录仍在那台。刚才打断的那一轮不会自动重跑。</p></> : busy ? <>{progress !== null && <ol className="device-link-steps" aria-label="关联进度" aria-live="polite">{['已换到这台自己的钥匙', '两台互相看的设置已备好', '正在重起这台后台，等它接上主设备'].map((label, index) => <li key={label} data-state={progress > index ? 'done' : 'waiting'}><span aria-label={progress > index ? '已完成' : '未完成'}>{progress > index ? '✓' : '○'}</span><span>{label}</span></li>)}</ol>}<p>接上以后才算关联成功。正在跑的那一轮会被打断，请先留在这里。</p></> : recovery ? <><p>这次关联已经改过本机设置；刚才正在跑的那一轮可能已被打断，不会自动重跑。</p><p>重试只连接主设备，不重复使用关联码。也可以退出连接，回到只用本机。</p></> : <><p>在主设备「设备 → 关联一台设备」复制完整关联码，到这里粘贴。</p><Field id="device-link-name" label="这台叫什么" value={name} disabled={uncertain} onKeyDown={holdComposingEnter} onChange={event => setName(event.target.value)} /><Field as="textarea" id="device-link-input" label="关联码" value={code} rows={4} autoComplete="off" spellCheck={false} disabled={uncertain} placeholder="把完整关联码粘贴在这里" onChange={event => setCode(event.target.value)} /><p>会重起这台的后台，正在跑的那一轮会被掐掉。鼠和文件不搬动。</p><p className="device-link-note">会打开这台的 Tailscale 门，主设备才看得到这台，只在你自己的 tailnet 里。点击关联就算同意。</p></>}
    {error && <ErrorState>{error}</ErrorState>}
  </Dialog>;
}
