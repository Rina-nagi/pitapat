import React from 'react';
import { useLiveClock } from './liveDuration.js';
import './login-expiry.css';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';

export function loginAge(since, now = Date.now()) {
  const started = Date.parse(since);
  if (!Number.isFinite(started)) return '刚刚';
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  if (seconds < 60) return '刚刚';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

export default function LoginExpiryBanner({ name, login, modelFailure, mobile = false, canRelogin = false, onRelogin }) {
  const now = useLiveClock(login?.needed === true);
  if (!login?.needed) return modelFailure ? <section className={`login-expiry-banner${mobile ? ' is-mobile' : ''}`}><div><strong>{name} 模型报错</strong></div><ErrorState>{modelFailure.message}</ErrorState></section> : null;
  return <section className={`login-expiry-banner${mobile ? ' is-mobile' : ''}`}>
    <div><strong>{name} 要重新登录</strong><small>登录过期 {loginAge(login.since, now)}了</small></div>
    <ErrorState>{login.message || 'Claude 登录过期了，请重新登录。'}</ErrorState>
    {mobile ? <small className="login-expiry-help">回电脑上重新登录，登好后这里会自己接着走。</small> : canRelogin && <Button onClick={onRelogin}>重新登录</Button>}
  </section>;
}
