import React, { useState } from 'react';
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix';
import { PhoneIcon } from '@phosphor-icons/react/dist/csr/Phone';
import ContextMenu, { contextMenuRequest } from '../src/ContextMenu.jsx';
import Icon from '../src/Icon.jsx';
import MobileIconButton from '../src/MobileIconButton.jsx';
import { useMobileCalls } from './MobileCallLayer.jsx';

export default function MobileWindowMenu({ caller, onFind, terminalOpen, onToggleTerminal, onSettings }) {
  const [request, setRequest] = useState(null);
  const calls = useMobileCalls();
  const items = [
    caller && calls.dialable(caller) && { label: '打电话', icon: <PhoneIcon size={18} weight="light" />, onSelect: () => calls.dial(caller) },
    onFind && { label: '在这扇窗里搜', icon: <Icon name="search" size={18} />, onSelect: onFind },
    onToggleTerminal && { label: terminalOpen ? '回到对话' : '终端看板', icon: <Icon name="console" size={18} />, onSelect: onToggleTerminal },
    onSettings && { label: '窗口设置', icon: <GearSixIcon size={18} weight="light" />, onSelect: onSettings },
  ].filter(Boolean);
  if (!items.length) return null;
  if (items.length === 1) return <MobileIconButton label={items[0].label} onClick={items[0].onSelect}>{items[0].icon}</MobileIconButton>;
  return <>
    <MobileIconButton label="窗口菜单" aria-haspopup="menu" aria-expanded={Boolean(request)} onClick={event => setRequest(contextMenuRequest(event))}><GearSixIcon size={18} weight="light" /></MobileIconButton>
    {request && <ContextMenu request={request} label="窗口菜单" items={items} onClose={() => setRequest(null)} />}
  </>;
}
