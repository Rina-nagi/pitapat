import React, { useEffect, useRef, useState } from 'react';
import { ArrowSquareOutIcon } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { MicrophoneIcon } from '@phosphor-icons/react/dist/csr/Microphone';
import { MicrophoneSlashIcon } from '@phosphor-icons/react/dist/csr/MicrophoneSlash';
import { ArrowUUpLeftIcon } from '@phosphor-icons/react/dist/csr/ArrowUUpLeft';
import { PhoneDisconnectIcon } from '@phosphor-icons/react/dist/csr/PhoneDisconnect';
import IconButton from '../IconButton.jsx';
import { callState, useCallDuration } from '../callStatus.js';
import useTailFit, { TRIMMED } from './useTailFit.js';
import './capsule.css';

const COLLAPSE_MS = 400;

const RING = [0, Math.PI / 2].map(shift => {
  const points = Array.from({ length: 97 }, (_, index) => {
    const angle = index / 96 * Math.PI * 2, radius = 44 + 3.2 * Math.sin(8 * angle + shift);
    return `${(radius * Math.cos(angle)).toFixed(2)},${(radius * Math.sin(angle)).toFixed(2)}`;
  });
  return `M${points.join('L')}Z`;
});

function Face({ avatar, ringing }) {
  return <span className="call-capsule-face">
    {ringing && <svg className="call-capsule-ring" viewBox="-50 -50 100 100" aria-hidden="true">{RING.map(path => <path key={path} d={path} />)}</svg>}
    {avatar ? <img src={avatar} alt="" /> : <span className="call-capsule-blank" />}
  </span>;
}

function Caption({ caption, lines }) {
  const prefix = lines > 1 ? `${caption.who} ` : '';
  const { measure, start } = useTailFit({ text: caption.text, prefix, lines, layout: lines });
  const cut = Math.max(start, caption.spokenTo ?? caption.text.length);
  return <p className={`call-capsule-caption${lines > 1 ? ' two' : ''}`}>
    {lines > 1 && <><span className="call-capsule-who">{caption.who}</span>{' '}</>}
    {start > 0 && TRIMMED}{caption.text.slice(start, cut)}<span className="call-capsule-unsaid">{caption.text.slice(cut)}</span>
    <span ref={measure} className="call-capsule-measure" aria-hidden="true" />
  </p>;
}

function Status({ summary, ringing }) {
  const { Icon } = callState(summary.phase);
  return <span className="call-capsule-status" data-tone={summary.tone ?? undefined}>
    {!ringing && <Icon size={16} weight="light" aria-hidden="true" />}<span>{summary.label}</span>
  </span>;
}

function Buttons({ summary, press }) {
  const { controls, muted } = summary;
  const MuteIcon = muted ? MicrophoneSlashIcon : MicrophoneIcon;
  return <div className="call-capsule-buttons">
    <IconButton className="call-capsule-button" aria-label="打开通话窗口" onClick={() => press('open')}><ArrowSquareOutIcon size={18} weight="light" aria-hidden="true" /></IconButton>
    <IconButton className="call-capsule-button" aria-label="静音" aria-pressed={muted} disabled={!controls.mute} onClick={() => press('mute')}><MuteIcon size={18} weight="light" aria-hidden="true" /></IconButton>
    {controls.retract !== 'none' && <IconButton className="call-capsule-button" aria-label="撤回最后一轮" disabled={controls.retract === 'off'} onClick={() => press('retract')}><ArrowUUpLeftIcon size={18} weight="light" aria-hidden="true" /></IconButton>}
    <span className="call-capsule-gap" />
    <IconButton className="call-capsule-button hangup" aria-label={controls.ended ? '关闭' : '挂断'} onClick={() => press('hangup')}><PhoneDisconnectIcon size={18} weight="fill" aria-hidden="true" /></IconButton>
  </div>;
}

function useCapsuleFeed(bridge) {
  const [summary, setSummary] = useState(null);
  const [avatar, setAvatar] = useState(null);
  useEffect(() => {
    const stopState = bridge.onState(setSummary);
    const stopAvatar = bridge.onAvatar(setAvatar);
    bridge.get().then(initial => {
      setSummary(current => current ?? initial.summary);
      setAvatar(current => current ?? initial.avatar);
    });
    return () => { stopState(); stopAvatar(); };
  }, [bridge]);
  return { summary, avatar };
}

function useHover() {
  const [open, setOpen] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    open,
    onPointerEnter: () => { clearTimeout(timer.current); setOpen(true); },
    onPointerLeave: () => { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(false), COLLAPSE_MS); },
  };
}

// 拖动不用 -webkit-app-region：Windows 上拖动区收不到指针事件，悬停展开就坏了。
function useDrag(bridge) {
  const last = useRef(null);
  const stop = () => { last.current = null; };
  return {
    onPointerDown: event => {
      if (event.button !== 0 || event.target.closest('button')) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      last.current = { x: event.screenX, y: event.screenY };
    },
    onPointerMove: event => {
      if (!last.current) return;
      const x = Math.round(event.screenX - last.current.x), y = Math.round(event.screenY - last.current.y);
      if (!x && !y) return;
      last.current = { x: last.current.x + x, y: last.current.y + y };
      bridge.moveBy({ x, y });
    },
    onPointerUp: stop,
    onPointerCancel: stop,
  };
}

function useReportedSize(bridge, box, shown) {
  useEffect(() => {
    const node = box.current;
    if (!node) return undefined;
    const observer = new ResizeObserver(() => {
      const { width, height } = node.getBoundingClientRect();
      bridge.size({ width: Math.ceil(width), height: Math.ceil(height) });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [bridge, box, shown]);
}

export default function CallCapsule({ bridge }) {
  const { summary, avatar } = useCapsuleFeed(bridge);
  const { open, ...hover } = useHover();
  const drag = useDrag(bridge);
  const box = useRef(null);
  const duration = useCallDuration(summary?.startedAt ?? null, summary?.phase);
  useReportedSize(bridge, box, Boolean(summary));
  if (!summary) return null;
  const caption = summary.caption;
  const ringing = summary.speaking;
  const saying = ringing && caption?.side === 'mouse';
  return <section ref={box} className={`call-capsule${open ? ' open' : saying ? ' saying' : ''}`} aria-label="通话中" {...hover} {...drag}>
    <div className="call-capsule-head">
      <Face avatar={avatar} ringing={ringing} />
      {saying && !open ? <Caption caption={caption} lines={1} /> : <Status summary={summary} ringing={ringing} />}
      {duration && <time className="call-capsule-time">{duration}</time>}
    </div>
    {open && caption && <div className="call-capsule-body"><Caption caption={caption} lines={2} /></div>}
    {open && <Buttons summary={summary} press={bridge.press} />}
  </section>;
}
