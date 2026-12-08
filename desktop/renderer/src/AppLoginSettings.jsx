import React, { useEffect, useRef, useState } from 'react';
import Switch from './Switch.jsx';
import Button from './Button.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { createAppLoginItemReader, emptyLoginItem } from './appLoginItemReader.js';
import { useSubmit } from './useSubmit.js';

export default function AppLoginSettings({ bridge, onRead }) {
  const [{ loginItem, loginError }, setView] = useState(emptyLoginItem);
  const owner = useRef(null), { pending, run } = useSubmit();
  useEffect(() => {
    const reader = createAppLoginItemReader(bridge);
    owner.current = reader;
    setView(reader.snapshot()); onRead(null);
    reader.subscribe(value => { setView(value); onRead(value.loginItem); });
    reader.read();
    return () => { reader.dispose(); owner.current = null; };
  }, [bridge, onRead]);
  const unavailable = !bridge?.getAppLoginItem;
  return <section className="settings-section" aria-labelledby="settings-this-app-title"><h2 id="settings-this-app-title">这台 App</h2>
    <div className="settings-section-heading"><span id="settings-login-item-label">开机自己打开</span><Switch aria-labelledby="settings-login-item-label" aria-describedby="settings-login-item-hint" aria-checked={loginItem?.enabled === true} disabled={unavailable || !loginItem || loginItem.disabled || pending} onClick={() => run(() => owner.current.set(!loginItem.enabled))} /></div>
    <p id="settings-login-item-hint" className="settings-note">登录这台电脑后，打开这台 App。默认关。</p>
    {!loginItem && !unavailable && !loginError && <LoadingState>正在读取系统登录项…</LoadingState>}
    {loginItem?.message && <p className="settings-note" role="status">{loginItem.message}</p>}
    {(loginError || unavailable) && <ErrorState>{loginError || '暂时读不到这台 App 的开机设置。'}</ErrorState>}
    {(!unavailable && (loginError || loginItem?.disabled && loginItem.supported !== false)) && <Button size="compact" disabled={pending} onClick={() => owner.current.read()}>重新读取</Button>}
  </section>;
}
