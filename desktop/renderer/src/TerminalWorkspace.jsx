import React from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import CloseButton from './CloseButton.jsx';
import TabList from './TabList.jsx';
import { PlusIcon } from '@phosphor-icons/react/dist/csr/Plus';
import TerminalSurface from './TerminalSurface.jsx';
import { DEVICE_TERMINAL_OWNER } from './terminalState.js';
import Tooltip from './Tooltip.jsx';
import './terminal.css';

export default function TerminalWorkspace({ store, activeWindow, deviceName, offline = false, fileContext, onOpenFile, Surface = TerminalSurface }) {
  const current = store.windows.get(activeWindow);
  const all = [...store.tabs.values()], tabs = all.filter(tab => tab.windowId === activeWindow);
  const deviceOwner = activeWindow === DEVICE_TERMINAL_OWNER;
  const label = deviceName && current && !deviceOwner ? `${deviceName} · ${current.name}` : current?.name;
  return <section className="terminal-workspace" hidden={!current} aria-label="终端工作区">
    {current && <div className="terminal-toolbar"><TabList className="terminal-tabs" aria-label="已打开的终端">{tabs.map(tab => <div className="terminal-tab" key={tab.key}>
      <Button variant="tab" className="terminal-tab-select" id={`${tab.key}-label`} aria-selected={current.selected === tab.key} aria-controls={`${tab.key}-panel`} onClick={() => store.select(tab.key)}>{tab.label}{tab.status === 'ended' ? ' · 已结束' : tab.status === 'opening' ? ' · 正在打开' : ''}</Button>
      <CloseButton className="terminal-close close-button" iconSize={12} aria-label={`关闭${tab.label}`} disabled={tab.closing} onClick={() => store.close(tab.key)} />
    </div>)}</TabList><Tooltip text={offline ? '那台设备没连上' : '新建终端'}><IconButton size="compact" className="terminal-add" aria-label="新建终端" disabled={offline} onClick={() => { if (!offline) store.add(activeWindow); }}><PlusIcon size={16} /></IconButton></Tooltip><Tooltip text={label}><span className="terminal-workspace-name">{label}</span></Tooltip><Button variant="ghost" size="compact" className="terminal-return" onClick={() => store.hide(activeWindow)}>{deviceOwner ? '回到设备页' : '回到对话'}</Button></div>}
    <div className="terminal-panels">{all.map(tab => {
      const active = tab.windowId === activeWindow && current?.selected === tab.key;
      return <div className="terminal-panel" id={`${tab.key}-panel`} key={tab.key} role="tabpanel" aria-labelledby={`${tab.key}-label`} hidden={!active}>
        {tab.error && <ErrorState>{tab.error}</ErrorState>}
        {tab.status === 'ended' && !tab.error && <p className="terminal-ended" role="status">终端已结束{Number.isInteger(tab.exitCode) ? `（退出码 ${tab.exitCode}）` : ''}，屏幕内容仍保留。</p>}
        <Surface tab={tab} store={store} active={active} fileContext={fileContext} onOpenFile={onOpenFile} />
      </div>;
    })}</div>
    <p className="terminal-footnote">这是你自己的终端，小机看不到也开不了。关掉 App，开着的终端和里面的命令就会停止。</p>
  </section>;
}
