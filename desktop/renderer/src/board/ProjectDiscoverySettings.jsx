import React from 'react';
import Button from '../Button.jsx';
import { ErrorState, LoadingState } from '../StatusMessage.jsx';

export default function ProjectDiscoverySettings({ discovery }) {
  if (!discovery || discovery.mode === 'readonly') return null;
  return <section className="setting-box">
    <h3>发现项目</h3>
    <p className="muted">看看 Claude Code 和 Codex 在哪些文件夹干过活。只看文件夹名，不看聊天；找到的只是推荐。</p>
    {discovery.status === 'loading' ? <LoadingState>正在读取…</LoadingState>
      : discovery.status === 'failed' ? <ErrorState>这次没找成 <Button variant="link" size="compact" className="project-discovery-retry" onClick={discovery.retry}>重试</Button></ErrorState>
        : <label><input type="checkbox" checked={discovery.consent === 'yes'} disabled={discovery.busy} onChange={event => discovery.changeConsent(event.target.checked)} />允许查看文件夹记录</label>}
    {discovery.error && <ErrorState>{discovery.error}</ErrorState>}
  </section>;
}
