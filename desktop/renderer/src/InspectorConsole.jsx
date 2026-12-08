import React, { useEffect, useRef, useState } from 'react';
import { Status } from './Conversation.jsx';
import { agentGroups } from './deviceStatus.js';
import { useAgentControls } from './useAgentControls.jsx';
import ContextUsage from './ContextUsage.jsx';
import { sessionChangeLocked, turnRunning } from './windowStatus.js';
import { newSessionHow } from './humanReviewHoldLabel.js';
import AgentConfirmDialog from './AgentConfirmDialog.jsx';
import GroupCard from './GroupCard.jsx';
import Button from './Button.jsx';
import SessionHistoryDialog from './SessionHistoryDialog.jsx';
import useDeviceHealth from './useDeviceHealth.js';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import useDeviceActions from './useDeviceActions.js';
import { backendNow } from './deviceClock.js';
import Tooltip from './Tooltip.jsx';
import '../mobile/mobile-dashboard.css';
import '../mobile/mobile-controls.css';

const folded = ['ready', 'offline'];

function ConsoleCard({ card, onOpenWindow, ...controls }) {
  const { id, name, presentation, status } = card;
  const { model, buttons } = useAgentControls({ ...controls, id, agent: card.agent, room: card.room, actions: card.actions, compact: true });
  const context = card.room?.context?.tokens > 0 && <ContextUsage context={card.room.context} label="" />;
  return <article className="console-agent" data-agent={id}>
    <div className="console-agent-head"><Status status={status.status} /><Tooltip><Button variant="ghost" size="compact" className="console-agent-name" aria-label={name} onClick={() => onOpenWindow(id)}>{presentation.name}</Button></Tooltip><div className="console-agent-buttons">{buttons}</div></div>
    {presentation.thread && <Tooltip text={presentation.thread}><p className="console-agent-thread">{presentation.thread}</p></Tooltip>}
    <p className="console-agent-state"><span className={`console-agent-detail ${status.status}`}>{[status.text, status.elapsed !== '—' && status.elapsed].filter(Boolean).join(' · ')}</span>{context}</p>
    {model}
  </article>;
}

function ConsoleGroup({ group, open, onToggle, children }) {
  const foldable = folded.includes(group.key);
  return <section className="console-group" aria-label={group.label}>
    <h3 className="console-group-title"><span>{group.label}</span>{foldable && open && <Button variant="ghost" size="compact" aria-expanded onClick={onToggle}>收起</Button>}<span>{group.items.length}</span></h3>
    <GroupCard>{foldable && !open ? <Button variant="row" className="console-group-folded" aria-expanded={false} onClick={onToggle}><span>{group.items.map(card => card.presentation.name).join('、')}</span><span>展开 ›</span></Button> : children}</GroupCard>
  </section>;
}

export default function InspectorConsole({ client, agents, rooms, workspaces, sideWindows, connected, abort, setNotice, onOpenWindow, onSaveSettings, onChangeSession }) {
  const state = useDeviceHealth(client, connected), [historyId, setHistoryId] = useState(null), historyReturn = useRef(null);
  const [confirm, setConfirm] = useState(null), [opened, setOpened] = useState(() => new Set());
  const ready = connected && state.device?.state === 'ready', capabilities = state.health?.capabilities || [];
  const canRestart = capabilities.includes('agent-restart-wake'), detailed = capabilities.includes('agent-status-detail');
  const { pending, onAction } = useDeviceActions(client, { active: true, visible: true, recovery: false, connected: ready, canRestart, agents, rooms, abort, setNotice });
  useEffect(() => { setHistoryId(null); setConfirm(null); }, [ready, state.revision]);
  const historyAgent = agents[historyId], historyRoom = rooms[historyId], confirmAgent = agents[confirm?.id];
  useEffect(() => { if (confirm && !confirmAgent) setConfirm(null); }, [confirm, confirmAgent]);
  const running = turnRunning(historyRoom?.state || historyAgent?.state);
  const locked = running || sessionChangeLocked(historyRoom);
  const groups = agentGroups({ agents, sideWindows, workspaces, detailed, now: backendNow(state.clock, performance.now()), canRestart, rooms, pending });
  const toggle = key => setOpened(current => new Set(current.has(key) ? [...current].filter(item => item !== key) : [...current, key]));
  const controls = { client, connected: ready, onSave: onSaveSettings, onOpenWindow,
    onHistory: id => { historyReturn.current = document.activeElement; setHistoryId(id); },
    onNewSession: id => setConfirm({ id, action: 'new-session' }),
    onAction: (id, action) => action === 'restart' ? setConfirm({ id, action }) : onAction(id, action) };
  const confirmed = () => { setConfirm(null); if (confirm.action === 'restart') onAction(confirm.id, 'restart'); else onChangeSession(confirm.id, undefined, newSessionHow(confirmAgent.humanReviewHold)); };
  return <section className="inspector-console" aria-label="小机状态">
    {!ready ? <p className="device-note">连上以后这里接着显示</p> : !state.health ? (state.error ? <ErrorState>{state.error}</ErrorState> : <LoadingState>正在读后台状态…</LoadingState>) : <>
      {state.error && <ErrorState>{state.error}</ErrorState>}
      {!detailed && <p className="device-note">这台的后台版本旧，只看得到忙不忙</p>}
      {!groups.length ? <EmptyState>还没有小机</EmptyState> : groups.map(group => <ConsoleGroup key={group.key} group={group} open={opened.has(group.key)} onToggle={() => toggle(group.key)}>
        {group.items.map(card => <ConsoleCard key={card.id} card={card} {...controls} />)}
      </ConsoleGroup>)}
    </>}
    {confirm && confirmAgent && ready && <AgentConfirmDialog action={confirm.action} name={confirmAgent.displayName || confirm.id} agent={confirmAgent} onClose={() => setConfirm(null)} onConfirm={confirmed} />}
    {historyId && historyAgent && ready && <SessionHistoryDialog key={historyId} api={client.api} windowId={historyId} runner={historyAgent.runner} running={running} locked={locked} exportConversation={client.bridge?.exportConversation} returnFocusRef={historyReturn} onSwitch={id => onChangeSession(historyId, id)} onClose={() => setHistoryId(null)} />}
  </section>;
}
