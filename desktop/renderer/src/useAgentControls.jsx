import React, { useState } from 'react';
import { StopIcon } from '@phosphor-icons/react/dist/csr/Stop';
import { PlayIcon } from '@phosphor-icons/react/dist/csr/Play';
import Icon from './Icon.jsx';
import ModelControls from './ModelControls.jsx';
import MobileIconButton from './MobileIconButton.jsx';
import { sessionChangeLocked, turnRunning } from './windowStatus.js';

const labels = { abort: '停下这一轮', restart: '重启进程（会打断这一轮）', wake: '现在叫起来' };
const captions = { abort: '停下', restart: '重启', wake: '唤醒' };

export function useAgentControls({ id, agent, room, actions, onAction, connected, client, onSave, onHistory, onNewSession, compact = false }) {
  const [saving, setSaving] = useState(false);
  const busy = turnRunning(room?.state || agent.state);
  const sessionLocked = !connected || busy || sessionChangeLocked(room) || saving;
  const model = agent.model || (agent.capabilities?.modelRequired === false && agent.launchReady === true && agent.model === null ? '默认模型' : '—');
  const editable = agent.transport === 'local' && agent.capabilities?.modelSelection === true && agent.launchReady;
  const caption = text => compact ? undefined : text;
  return {
    model: editable ? <ModelControls mobile modelInputId={`mobile-model-${id}`} client={client} runner={agent.runner} provider={agent.provider} capabilities={agent.capabilities} model={agent.model} effort={agent.effort} ready={connected} onSave={values => onSave(id, values)} onSaving={setSaving} />
      : <div className="mobile-model-readonly"><span>{model}</span><span aria-label="当前推理档位">{agent.effort || '默认'}</span></div>,
    buttons: <>
      <MobileIconButton label="会话记录" caption={caption('记录')} disabled={!connected || saving} onClick={() => onHistory(id)}><Icon name="time" size={16} /></MobileIconButton>
      <MobileIconButton label="新建" caption={caption('新建')} disabled={sessionLocked} onClick={() => onNewSession(id)}><Icon name="plus" size={16} /></MobileIconButton>
      {actions.map(({ action, disabled }) => <MobileIconButton key={action} label={labels[action]} caption={caption(captions[action])} disabled={disabled || !connected || saving} onClick={() => onAction(id, action)}>
        {action === 'abort' ? <StopIcon size={16} weight="light" /> : action === 'wake' ? <PlayIcon size={16} weight="light" /> : <Icon name="forge" size={16} />}
      </MobileIconButton>)}
    </>,
  };
}
