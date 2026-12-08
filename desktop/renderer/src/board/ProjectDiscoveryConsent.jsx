import React from 'react';
import Button from '../Button.jsx';
import { ErrorState } from '../StatusMessage.jsx';

export default function ProjectDiscoveryConsent({ discovery }) {
  if (discovery.mode !== 'local' || discovery.consent !== 'unasked') return null;
  return <section className="project-discovery-consent">
    <p><strong>要不要看看 Claude Code 和 Codex 在哪些文件夹干过活？</strong><br />只看文件夹名，不看聊天。找到的只是推荐，你点了才加。</p>
    <Button variant="secondary" size="compact" className="project-discovery-accept" disabled={discovery.busy} onClick={() => discovery.changeConsent(true)}>看看</Button>
    <Button variant="secondary" size="compact" className="project-discovery-decline" disabled={discovery.busy} onClick={() => discovery.changeConsent(false)}>先不用</Button>
    {discovery.error && <ErrorState>{discovery.error}</ErrorState>}
  </section>;
}
