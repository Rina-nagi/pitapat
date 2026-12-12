import React from 'react';
import { callState, useCallDuration } from '../callStatus.js';

const WAVE = Object.freeze([0.35, 0.6, 1, 0.7, 0.45]);

function Waves({ heights }) {
  return <span className="call-waves" aria-hidden="true">
    {heights.map((height, index) => <i key={index} style={{ '--h': height, '--d': `-${(index * 0.17).toFixed(2)}s` }} />)}
  </span>;
}

export default function CallWho({ name, avatar, phase, speaking, startedAt, big }) {
  const { Icon, text, tone } = callState(phase);
  const duration = useCallDuration(startedAt, phase);
  return <div className={`call-who${big ? ' big' : ''}${speaking ? ' speaking' : ''}`}>
    <div className="call-face"><Waves heights={WAVE} /><img src={avatar} alt="" /><Waves heights={WAVE.toReversed()} /></div>
    <h1>{name}</h1>
    <p className="call-state" data-tone={tone}>
      <Icon size={16} weight="light" aria-hidden="true" /><span aria-live="polite">{text}</span>
      {duration && <><span aria-hidden="true">·</span><time>{duration}</time></>}
    </p>
  </div>;
}
