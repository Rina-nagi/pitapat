import React from 'react';
import { MicrophoneIcon } from '@phosphor-icons/react/dist/csr/Microphone';
import { MicrophoneSlashIcon } from '@phosphor-icons/react/dist/csr/MicrophoneSlash';
import { PhoneDisconnectIcon } from '@phosphor-icons/react/dist/csr/PhoneDisconnect';
import { ArrowUUpLeftIcon } from '@phosphor-icons/react/dist/csr/ArrowUUpLeft';
import IconButton from '../IconButton.jsx';
import { controlsOf } from './callSummary.js';

function Control({ label, className = '', children }) {
  return <div className={`call-control-cell ${className}`}>{children}<span aria-hidden="true">{label}</span></div>;
}

export default function CallControls({ phase, muted, send, retract }) {
  const { mute, ended } = controlsOf(phase, retract);
  const MuteIcon = muted ? MicrophoneSlashIcon : MicrophoneIcon;
  return <div className="call-controls">
    <Control label="静音">
      <IconButton className="call-control" aria-label="静音" aria-pressed={muted} disabled={!mute} onClick={() => send({ type: 'mute', muted: !muted })}><MuteIcon size={22} weight="light" aria-hidden="true" /></IconButton>
    </Control>
    <Control label={ended ? '关闭' : '挂断'} className="hangup">
      <IconButton className="call-control" aria-label={ended ? '关闭' : '挂断'} onClick={() => send({ type: 'hangup' })}><PhoneDisconnectIcon size={24} weight="fill" aria-hidden="true" /></IconButton>
    </Control>
    {retract.shown
      ? <Control label="撤回"><IconButton className="call-control" aria-label="撤回最后一轮" disabled={retract.disabled} onClick={retract.press}><ArrowUUpLeftIcon size={22} weight="light" aria-hidden="true" /></IconButton></Control>
      : <div className="call-control-cell slot" aria-hidden="true" />}
  </div>;
}
