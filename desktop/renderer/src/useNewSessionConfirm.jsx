import React, { useEffect, useRef, useState } from 'react';
import AgentConfirmDialog from './AgentConfirmDialog.jsx';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import { handoffModes } from './handoffModes.js';
import { holdNewSessionText, newSessionHow } from './humanReviewHoldLabel.js';
import './confirm-dialog.css';
import './handoff-mode-selector.css';

const offersBlank = agent => agent.transport === 'local' && agent.capabilities?.resume === true && !holdNewSessionText(agent.humanReviewHold);

function NewSessionChoiceDialog({ agent, onChoose, onClose }) {
  const handoff = useRef(null);
  const options = [
    { value: 'handoff', label: '写交接再开', description: handoffModes.find(mode => mode.value === agent.compactKind).newSession, ref: handoff },
    { value: 'blank', label: '开空白会话', description: '不写交接，新会话从零开始。' },
  ];
  return <Dialog title="开新会话？" titleId="new-session-title" className="ui-confirm-dialog" initialFocusRef={handoff} onCloseRequest={onClose} actions={<Button onClick={onClose}>取消</Button>}>
    <p>原来的会话留在会话记录里。</p>
    <div className="handoff-mode-selector">{options.map(option => <Button variant="card" key={option.value} ref={option.ref} aria-labelledby={`new-session-${option.value}`} aria-describedby={`new-session-${option.value}-hint`} onClick={() => onChoose(option.value)}>
      <span className="handoff-mode-copy"><span id={`new-session-${option.value}`}>{option.label}</span><span id={`new-session-${option.value}-hint`} className="handoff-mode-hint">{option.description}</span></span>
    </Button>)}</div>
  </Dialog>;
}

export default function useNewSessionConfirm({ selected, locked, agent, name, changeSession, onAsk }) {
  const [target, setTarget] = useState(null);
  useEffect(() => { if (target && (target !== selected || locked || !agent)) setTarget(null); }, [target, selected, locked, agent]);
  const request = () => { if (locked) return; onAsk(); setTarget(selected); };
  const confirm = how => { setTarget(null); changeSession(selected, undefined, how); };
  const choose = start => confirm({ blank: start === 'blank', ifUnheld: true });
  const close = () => setTarget(null);
  const open = target === selected && !locked && agent;
  const dialog = !open ? null : offersBlank(agent)
    ? <NewSessionChoiceDialog agent={agent} onChoose={choose} onClose={close} />
    : <AgentConfirmDialog action="new-session" name={name} agent={agent} onClose={close} onConfirm={() => confirm(newSessionHow(agent.humanReviewHold))} />;
  return { request, dialog };
}
