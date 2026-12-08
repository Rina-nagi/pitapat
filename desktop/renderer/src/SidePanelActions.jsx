import React from 'react';
import IconButton from './IconButton.jsx';
import { ArrowLineRightIcon } from '@phosphor-icons/react/dist/csr/ArrowLineRight';
import { ArrowSquareInIcon } from '@phosphor-icons/react/dist/csr/ArrowSquareIn';
import { ArrowSquareOutIcon } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { CornersInIcon } from '@phosphor-icons/react/dist/csr/CornersIn';
import { CornersOutIcon } from '@phosphor-icons/react/dist/csr/CornersOut';
import { SidebarSimpleIcon } from '@phosphor-icons/react/dist/csr/SidebarSimple';
import Tooltip from './Tooltip.jsx';

function Action({ className, label, title, onClick, children }) {
  return <Tooltip text={title}><IconButton size="compact" className={className} aria-label={label} onClick={onClick}>{children}</IconButton></Tooltip>;
}

export default function SidePanelActions({ popout, floating, full, canPopout, onRecall, onMode, onPopout, onHide }) {
  if (popout) return <div className="side-panel-actions"><Action className="side-panel-recall" label="收回" title="收回到主窗口" onClick={onRecall}><ArrowSquareInIcon size={15} weight="light" /></Action></div>;
  return <div className="side-panel-actions">
    {(floating || full) && <Action className="side-panel-dock" label="停回右边" title="停回右边" onClick={() => onMode('docked')}><ArrowLineRightIcon size={15} weight="light" /></Action>}
    <Action className="side-panel-maximize" label={full ? '还原' : '铺满'} title={full ? '还原' : '铺满'} onClick={() => onMode(full ? 'restore' : 'full')}>{full ? <CornersInIcon size={15} weight="light" /> : <CornersOutIcon size={15} weight="light" />}</Action>
    {canPopout && <Action className="side-panel-popout" label="弹出" title="弹出成单独的窗口" onClick={onPopout}><ArrowSquareOutIcon size={15} weight="light" /></Action>}
    <Action className="side-panel-hide" label="收起" title="收起浏览区" onClick={onHide}><SidebarSimpleIcon size={15} weight="light" mirrored /></Action>
  </div>;
}
