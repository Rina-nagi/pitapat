import React, { useState } from 'react';
import FileTabContent from '../src/FileTabContent.jsx';
import Button from '../src/Button.jsx';
import MobileRecentFiles from './MobileRecentFiles.jsx';

export default function MobileFilePage({ tab, files, deviceName, client, connected, capabilities, onBack, onSelect, onClose, onOpenFile, onPersistable, onRetryDevice }) {
  const [recentOpen, setRecentOpen] = useState(false);
  return <section className="mobile-file-page" aria-label={`文件 ${tab.name}`}>
    <header className="mobile-file-header"><Button variant="ghost" className="mobile-file-back" onClick={onBack}>← 返回</Button><strong>{tab.name}</strong><Button variant="ghost" className="mobile-file-recent" onClick={() => setRecentOpen(true)}>最近</Button></header>
    <div className="mobile-file-content"><FileTabContent tab={tab} client={client} connected={connected} capabilities={capabilities} onClose={() => onClose(tab.key)} onOpenFile={onOpenFile} onPersistable={onPersistable} onRetryDevice={onRetryDevice} toolbar={false} /></div>
    {recentOpen && <MobileRecentFiles files={files} active={tab.key} deviceName={deviceName} onSelect={key => { onSelect(key); setRecentOpen(false); }} onClose={onClose} onDismiss={() => setRecentOpen(false)} />}
  </section>;
}
