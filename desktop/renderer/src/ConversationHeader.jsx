import React from 'react';
import { EmptyState } from './StatusMessage.jsx';
import GroupMemberMenu from './GroupMemberMenu.jsx';
import { EditableName } from './EditableIdentity.jsx';
import { Status } from './Conversation.jsx';
import { avatarFor } from './avatars.js';
import { statusText, windowStatus } from './windowStatus.js';
import { windowIssueLabels } from './humanReviewHoldLabel.js';
import { quotaSwapLabel } from './quotaSwapLabel.js';
import { companionWindowState, dormantWindowStatus } from './companionWindowState.js';
import Tooltip from './Tooltip.jsx';
import './companion-relay.css';

export function AvatarStatus({ avatar, status, statusLabel, small = false }) {
  return <div className={`avatar-status ${small ? 'compact' : ''}`}>
    <img className="avatar-image" src={avatar} alt="" />
    <span className="avatar-status-badge"><Status status={status} label={statusLabel} /></span>
  </div>;
}

export default function ConversationHeader({ name, presentation, brain, avatar, status, humanReviewHold, modelFailure, quotaSwap, companion, archived, onRename }) {
  const issueLabels = windowIssueLabels(humanReviewHold, modelFailure);
  const swapLabel = quotaSwapLabel(quotaSwap);
  const dormantStatus = dormantWindowStatus(companionWindowState(companion), status);
  return <div className="session-caption private-caption">
    <AvatarStatus avatar={avatar} status={status} statusLabel={dormantStatus} small />
    <Tooltip text={brain ? `${name} · ${brain}` : name}><span className="conversation-name"><EditableName name={name} displayName={presentation.name} onSave={onRename} disabled={archived} />{issueLabels.map(label => <small className="human-review-hold-label" key={label}>{label}</small>)}{swapLabel && <small className="quota-swap-label">{swapLabel}</small>}{dormantStatus && <small className="companion-header-status">{dormantStatus}</small>}{archived && <small className="companion-header-status">已归档</small>}</span></Tooltip>
  </div>;
}

export function groupMembers({ agents, rooms = {}, avatars = {}, connected }) {
  const members = Object.entries(agents);
  return members.map(([id, agent]) => {
    const name = agent.displayName || id;
    const status = windowStatus(agent, rooms[id], connected, 'unknown');
    const sameName = members.filter(([, item]) => item.displayName === name);
    const ambiguous = sameName.filter(([, item]) => item.model === agent.model).length > 1;
    return { id, name, status, model: agent.model, avatar: avatars[id] || avatarFor(id, undefined, name), sameName: sameName.length > 1, ambiguous };
  });
}

export function GroupMembers({ agents, rooms = {}, avatars = {}, onRename, onArchive, connected }) {
  const members = groupMembers({ agents: Object.fromEntries(Object.entries(agents).filter(([, agent]) => !agent.side)), rooms, avatars, connected });
  return <section className="group-members" aria-label="群成员">
    {!members.length && <EmptyState>还没有鼠鼠加入</EmptyState>}
    <ul>{members.map(({ id, name, status, model, avatar, sameName, ambiguous }) => {
      return <Tooltip key={id} text={`${name} · ${model || '模型未知'} · ${statusText(status)}`}><li data-member={id}>
        <AvatarStatus avatar={avatar} status={status} small />
        <GroupMemberMenu name={name} status={status} pending={!connected} onRename={value => onRename(id, value)} onArchive={() => onArchive(id)}><Tooltip text={name}><span className="group-member-name">{name}</span></Tooltip>
          {sameName && <Tooltip text={`${model || '模型未知'} · ${id}`}><small className="group-member-model">{model || '模型未知'}{ambiguous && ` · ${id.slice(0, 8)}`}</small></Tooltip>}
        </GroupMemberMenu>
        <small className={`group-member-state ${status}`}>{statusText(status)}</small>
      </li></Tooltip>;
    })}</ul>
  </section>;
}
