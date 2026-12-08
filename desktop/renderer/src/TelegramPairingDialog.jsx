import React, { useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { useSubmit } from './useSubmit.js';

export default function TelegramPairingDialog({ name, onRead, onConnect, onDisconnect, onOpenLink, onClose, disabled = false }) {
  const closeButton = useRef(null), mounted = useRef(false), revision = useRef(0);
  const [status, setStatus] = useState(null), [token, setToken] = useState('');
  const { pending: saving, error, setError, run } = useSubmit({ errorText: failure => failure.message });
  const read = async () => {
    const current = ++revision.current;
    setError('');
    try {
      const next = await onRead();
      if (mounted.current && current === revision.current) setStatus(next);
    } catch (failure) {
      if (mounted.current && current === revision.current) setError(failure?.message || '连接状态读取失败，请重试。');
    }
  };
  useEffect(() => {
    mounted.current = true; read();
    return () => { mounted.current = false; revision.current++; };
  }, []);
  const changePairing = (action, fallback, connecting = false) => run(async () => {
    try { return await action(); }
    catch (failure) {
      if (connecting && mounted.current) setStatus(current => ({ ...current, state: 'failed' }));
      throw new Error(failure?.message || fallback);
    }
  }, { onSuccess: next => { setStatus(next); setToken(''); } });
  const connect = event => {
    event.preventDefault();
    if (disabled || !token.trim()) return;
    return changePairing(() => onConnect(token), '连接失败，请检查 Token。', true);
  };
  const disconnect = () => {
    if (!disabled) return changePairing(onDisconnect, '断开失败，请重试。');
  };
  const state = saving ? 'connecting' : status?.state;
  const connected = !!status?.username;
  return <Dialog className="telegram-pairing" title={<>{name} · 配对手机</>} titleId="telegram-pairing-title" closeLabel="关闭手机配对" closeDisabled={saving} closeButtonRef={closeButton} initialFocusRef={closeButton} onCloseRequest={() => { if (!saving) onClose(); }}>
    <p className="profile-description">连接独立的 Telegram Bot，离开电脑后也能继续在这个窗口聊天。</p>
    {!status && !error ? <LoadingState>正在读取连接状态…</LoadingState> : connected ? <section className="telegram-connected">
      <div className={`telegram-status ${state === 'failed' ? 'failed' : 'connected'}`} role="status"><span />{state === 'failed' ? '连接失败，正在重试' : '已连接'}</div>
      <strong>@{status.username}</strong>
      <p>{status.bound ? '手机已绑定。这个 Bot 只接收首位私聊用户。' : '在手机上打开 Bot 并发送第一条消息，即可完成绑定。'}</p>
      <button className="telegram-link" disabled={saving} onClick={() => onOpenLink(status.url)}>在手机打开 t.me/{status.username}</button>
      <Button className="telegram-disconnect" disabled={saving || disabled} onClick={disconnect}>断开连接</Button>
    </section> : <form className="telegram-form" onSubmit={connect}>
      <label>Telegram Bot Token<Field type="password" autoComplete="off" value={token} disabled={saving || disabled} onChange={event => setToken(event.target.value)} placeholder="从 BotFather 粘贴 Token" /></label>
      <button type="button" className="telegram-link" disabled={saving} onClick={() => onOpenLink('https://t.me/BotFather')}>生成新 Bot · 打开 BotFather</button>
      <Button type="submit" variant="primary" className="telegram-connect" disabled={saving || disabled || !token.trim()}>{saving ? '正在验证…' : '连接'}</Button>
      {state === 'failed' && <div className="telegram-status failed" role="status"><span />连接失败</div>}
    </form>}
    {error && <ErrorState>{error}</ErrorState>}
  </Dialog>;
}
