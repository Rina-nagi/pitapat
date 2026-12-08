import React, { useEffect, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import GroupCard from './GroupCard.jsx';
import { Status } from './Conversation.jsx';
import { orderStatusText } from './orderStatus.js';
import { avatarFor } from './avatars.js';
import { windowStatus } from './windowStatus.js';
import { threadOwnerWindow, sideWindowOrders } from './projectSidebarData.js';
import Tooltip from './Tooltip.jsx';
import SidebarPageMore from './SidebarPageMore.jsx';

export default function ProjectSidebarThread({ line, data, client, crew, selected, onOpenWindow, onOpenBoard }) {
  const [open, setOpen] = useState(false);
  const { thread, windows, awake, reason } = line;
  const owner = threadOwnerWindow(thread, crew.workspaces, crew.agents, crew.sideWindows);
  const branches = data.branches[thread.name];
  useEffect(() => { if (open) data.loadBranches(thread.name); }, [open, client, client.revision()]);
  const portrait = (id, name) => crew.avatars[id] || avatarFor(id, undefined, name);
  const rows = [...windows].sort((a, b) => Number(a.side.collected === true) - Number(b.side.collected === true));
  return <div className="project-sidebar-thread" data-thread={thread.name}>
    <Tooltip text={thread.name}><Button variant="ghost" size="compact" className="project-thread-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="project-sidebar-name">{thread.name}</span>
      {!!awake.length && <span className="project-sidebar-avatars" aria-label={awake.map(side => side.mouseName || side.displayName).join('、')}>{awake.map(side => <Tooltip key={side.id} text={side.mouseName || side.displayName}><img src={portrait(side.id, side.mouseName || side.displayName)} alt={side.mouseName || side.displayName} /></Tooltip>)}</span>}
      {thread.project && line.group === 'rest' && <Tooltip text={reason}><small className="project-sidebar-reason">{reason}</small></Tooltip>}
    </Button></Tooltip>
    {open && <>
      <GroupCard avatars className="project-sidebar-windows">
        <Tooltip text={owner.id ? owner.name : `${owner.name} · ${owner.unavailable}`}><Button variant="row" className={`project-sidebar-window${owner.id === selected ? ' selected' : ''}`} aria-pressed={owner.id === selected} data-owner="true" disabled={!owner.id} onClick={() => onOpenWindow(owner.id)}>
          <img src={portrait(owner.id, owner.name)} alt="" /><span className="project-window-text"><span className="project-window-name">{owner.name}<small>负责人 · 主窗</small></span><Tooltip text={thread.next}><small className="project-window-doing">{thread.next ? `下一步：${thread.next}` : '还没写下一步'}</small></Tooltip></span>
        </Button></Tooltip>
        {rows.map(side => {
          const collected = side.side.collected === true, agent = crew.agents[side.id];
          const name = side.mouseName || agent?.displayName || side.displayName;
          const orders = sideWindowOrders(side, thread, crew.orders, crew.workspaces);
          const branch = branches?.items.find(item => item.name === side.side.branch);
          const doing = orders.length ? orders.map(order => `${order.id} ${orderStatusText(order.status)} · ${order.title}`).join('；')
            : branch?.next ? `下一步：${branch.next}` : branches?.error ? '分支的下一步没取到' : !branches?.loaded ? crew.transport === 'ready' ? '正在读取下一步…' : '没连上，下一步还没读到' : '还没写下一步';
          return <Tooltip key={side.id} text={side.displayName}><Button variant="row" className={`project-sidebar-window${collected ? ' collected' : ''}${side.id === selected ? ' selected' : ''}`} aria-pressed={side.id === selected} data-window={side.id} disabled={!agent} aria-label={`${name}${collected ? ' · 收了' : ''}`} onClick={() => onOpenWindow(side.id)}>
            <img src={portrait(side.id, name)} alt="" /><span className="project-window-text"><span className="project-window-name">{name}{collected && <small>已收起</small>}</span><Tooltip text={doing}><small className="project-window-doing">{doing}</small></Tooltip></span>{!collected && <Status status={windowStatus(agent, crew.rooms[side.id], true, 'error')} />}
          </Button></Tooltip>;
        })}
      </GroupCard>
      {branches && <SidebarPageMore read={branches} onMore={() => data.moreBranches(thread.name)} />}
      {branches?.error && <div><ErrorState>{branches.error}</ErrorState><Button variant="ghost" size="compact" onClick={() => data.loadBranches(thread.name)}>重试</Button></div>}
      {onOpenBoard && <Button variant="link" size="compact" className="project-sidebar-board" onClick={() => onOpenBoard({ layer: 'thread', name: thread.name })}>{line.group === 'ask' ? '去看板里拍' : '在看板里看这条线'} ›</Button>}
    </>}
  </div>;
}
