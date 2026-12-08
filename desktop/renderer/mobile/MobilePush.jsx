import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { createPhonePush } from './phonePush.js';
import Button from '../src/Button.jsx';
import { ErrorState, LoadingState } from '../src/StatusMessage.jsx';

export default function MobilePush({ client, connected }) {
  const [push] = useState(() => createPhonePush(client));
  const state = useSyncExternalStore(push.subscribe, push.snapshot);
  useEffect(() => { push.start(); return push.dispose; }, [push]);
  const messages = { install: '加到主屏幕以后才能开推送', unsupported: '这个浏览器收不了推送', off: '未开启', on: '已开启', denied: '推送被系统关了，去系统设置里给这个 App 打开' };
  const error = state.errorAction === 'enable' ? '开推送没成功' : state.errorAction === 'disable' ? '关闭推送没成功' : '暂时读不到推送状态';
  const unavailable = ['install', 'unsupported', 'checking', 'denied'].includes(state.phase);
  const retry = state.errorAction === 'enable' ? push.enable : state.errorAction === 'disable' ? push.disable : push.retry;
  return <section className="mobile-push"><h2>推送</h2>
    {state.phase === 'error' ? <ErrorState>{error}</ErrorState> : state.phase === 'checking' ? <LoadingState>正在读取推送状态…</LoadingState> : <p role="status">{messages[state.phase]}</p>}
    {state.phase === 'error' ? <Button variant="secondary" className="mobile-push-retry" disabled={state.busy || !connected} onClick={retry}>再试一次</Button> : state.enabled ? <Button variant="secondary" className="mobile-push-disable" disabled={state.busy || !connected} onClick={push.disable}>关闭推送</Button> : state.phase !== 'denied' && <Button variant="secondary" className="mobile-push-enable" disabled={state.busy || !connected || unavailable} onClick={push.enable}>开启推送</Button>}
    {state.busy && state.phase !== 'checking' && <p role="status">正在处理…</p>}{!connected && <p>连上家这台后才能更改推送</p>}<p>离开 App 时，小机回完话或等你确认会通知你；不会替你允许工具。</p></section>;
}
