import React from 'react';
import Button from './Button.jsx';
import LoginHookPaths from './LoginHookPaths.jsx';
import { claudeHookCount, claudeHookSources } from './workspaceHookReads.js';
import './login-hooks.css';

export default function LoginHookNotice({ preview, brandName, targetName, disabled, onMove, onSkip }) {
  return <section className="login-hook-notice" aria-labelledby="login-hook-notice-title">
    <p><b id="login-hook-notice-title">这个工作区有 {brandName} 自己挂的 {claudeHookCount(preview)} 条 Hook</b>（在 <LoginHookPaths paths={claudeHookSources(preview.movable, preview.staying, preview.already)} />），换到 {targetName} 以后它们不会跟着走。</p>
    <p>搬进 App 以后，各家窗口都跑同一份。</p>
    <div className="login-hook-actions">
      <Button variant="primary" disabled={disabled} onClick={onMove}>搬进 App，再换</Button>
      <Button disabled={disabled} onClick={onSkip}>不搬，照样换</Button>
    </div>
  </section>;
}
