import React, { useContext, useEffect, useState } from 'react';
import { OrdinaryConversation } from './ordinaryConversation.js';

export default function WashNotice({ wash, washLocked, board, messageId }) {
  const ordinary = useContext(OrdinaryConversation);
  const [hidden, setHidden] = useState(false);
  const done = wash?.phase === 'done';
  const automatic = ordinary && !board && wash?.auto;
  const left = done ? 4000 - (Date.now() - wash.at) : 0;
  useEffect(() => {
    setHidden(false);
    if (!done || left <= 0 || automatic) return;
    const timer = setTimeout(() => setHidden(true), left);
    return () => clearTimeout(timer);
  }, [wash, ordinary, board]);
  if (!wash || hidden || (done && (left <= 0 || automatic))) return null;
  if (automatic && wash.sourcePhase === 'start') return <p className="session-separator" role="status">— {wash.text} —</p>;
  const locked = washLocked === true && ['skipped', 'prewrite_failed'].includes(wash.phase);
  const lockText = !locked ? '' : wash.phase === 'prewrite_failed'
    ? '窗口锁住了，只收你的话；正在让它自己写交接换窗。'
    : '窗口锁住了，只收你的话，别的消息先排着；点洗脸重试。';
  return <p className={board ? 'board-note' : `wash-progress wash-${wash.phase}${wash.auto && wash.sourcePhase === 'start' ? ' is-auto-start' : ''}`} role="status" data-chat-message-id={messageId}>{ordinary && !board ? <><span className="conversation-notice-slot" aria-hidden="true">·</span><span>{wash.text}{lockText}</span></> : <>{board ? '· ' : ''}{wash.text}{lockText}</>}</p>;
}
