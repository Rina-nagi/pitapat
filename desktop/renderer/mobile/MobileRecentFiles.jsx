import React from 'react';
import Button from '../src/Button.jsx';
import CloseButton from '../src/CloseButton.jsx';
import { EmptyState } from '../src/StatusMessage.jsx';
import Tooltip from '../src/Tooltip.jsx';

function fileDirectory(tab) {
  const path = tab.path.replace(/\/+$/, '');
  const separator = path.lastIndexOf('/');
  const directory = separator < 0 ? '.' : path.slice(0, separator) || '/';
  if (tab.location === 'home') return directory === '.' ? '~' : `~/${directory.replace(/^\/+/, '')}`;
  if (tab.location === 'disk') return directory === '.' ? '/' : `/${directory.replace(/^\/+/, '')}`;
  const drive = tab.location.match(/^disk:([A-Za-z])$/);
  if (drive) return `${drive[1].toUpperCase()}:/${directory === '.' ? '' : directory.replace(/^\/+/, '')}`;
  return directory;
}

export default function MobileRecentFiles({ files, active, deviceName, onSelect, onClose, onDismiss }) {
  return <div className="mobile-recent-backdrop" role="presentation" onClick={onDismiss}>
    <section className="mobile-recent-files" role="dialog" aria-modal="true" aria-label="最近文件" onClick={event => event.stopPropagation()}>
      <header><h2>最近</h2><CloseButton aria-label="关闭最近文件" iconSize={13} onClick={onDismiss} /></header>
      {!files.length ? <EmptyState>还没有最近文件。</EmptyState> : <div className="mobile-recent-list">{[...files].reverse().map(tab => <div className={`mobile-recent-row${tab.key === active ? ' active' : ''}`} key={tab.key}>
        <Button variant="ghost" className="mobile-recent-open" onClick={() => onSelect(tab.key)}><strong>{tab.name}</strong><span>{deviceName}</span><Tooltip text={fileDirectory(tab)}><small>{fileDirectory(tab)}</small></Tooltip></Button>
        <CloseButton aria-label={`从最近移除 ${tab.name}`} iconSize={12} onClick={() => onClose(tab.key)} />
      </div>)}</div>}
    </section>
  </div>;
}
