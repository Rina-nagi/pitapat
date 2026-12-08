import React from 'react';
import ConfirmDialog from './ConfirmDialog.jsx';
import { handoffModes } from './handoffModes.js';
import { holdNewSessionText } from './humanReviewHoldLabel.js';

const newSessionText = agent => holdNewSessionText(agent.humanReviewHold) || `${handoffModes.find(mode => mode.value === agent.compactKind).newSession}原来的会话留在会话记录里。`;

const dialogs = {
  restart: (name, agent) => [`重启 ${name}？`, '确认', `${agent.turn ? '这一轮会被打断，' : ''}是否现在重启？重启后接着原来的会话。`],
  abort: name => [`停下 ${name}？`, '确认停下', '确定停下它正在跑的这一轮吗？'],
  'new-session': (name, agent) => ['开新会话？', '确认', newSessionText(agent)],
};

export default function AgentConfirmDialog({ action, name, agent, onConfirm, onClose }) {
  const [title, confirmLabel, text] = dialogs[action](name, agent);
  return <ConfirmDialog title={title} titleId="agent-confirm-title" confirmLabel={confirmLabel} onConfirm={onConfirm} onCloseRequest={onClose}><p>{text}</p></ConfirmDialog>;
}
