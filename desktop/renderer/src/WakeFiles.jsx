import React, { useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import { createPortal } from 'react-dom';
import Button from './Button.jsx';
import WakeFilePicker from './WakeFilePicker.jsx';
import './workspace-docs.css';

export default function WakeFiles({ client, workspaceId, items, onChange, onSkip, disabled, error }) {
  const [picking, setPicking] = useState(false), [notice, setNotice] = useState('');
  const select = item => {
    if (disabled) return;
    setPicking(false);
    if (items.some(value => value.path === item.path)) { setNotice('已经加过了'); return; }
    setNotice(''); onChange([...items, item]);
  };
  return <section className="workspace-docs" aria-label="开窗时带上这些文件">
    <h3>开窗时带上这些文件 <small className="settings-note">可选</small></h3>
    {!items.length && <p>不带额外文件</p>}
    {items.map((item, index) => <div className="workspace-doc-row" key={index}><p><b>{item.name}</b></p><div><div className="workspace-doc-actions"><p>{item.mode === 'command' ? item.command.join(' ') : item.path}</p><Button variant="ghost" size="compact" disabled={disabled} aria-label={`移除 ${item.name}`} onClick={() => { setNotice(''); onChange(items.filter((_, position) => position !== index)); }}>移除</Button></div>{item.mode !== 'file' && <p className="settings-note">在配置文件里设的，这里不改</p>}</div></div>)}
    <div className="workspace-doc-actions"><Button disabled={disabled} onClick={() => setPicking(true)}>选文件</Button><Button variant="ghost" disabled={disabled} onClick={() => { setNotice(''); onSkip(); }}>不填，跳过</Button></div>
    {notice && <p role="status">{notice}</p>}{error && <ErrorState>{error}</ErrorState>}
    {picking && !disabled && createPortal(<WakeFilePicker client={client} workspaceId={workspaceId} onSelect={select} onClose={() => setPicking(false)} />, document.body)}
  </section>;
}
