import React from 'react';
import Button from './Button.jsx';
import CloseButton from './CloseButton.jsx';
import { messageTime } from './timeText.js';
import './search-jump.css';

const failures = {
  gone: '要找的那条已经撤回或删掉了，这里是这扇窗最新的地方。',
  unsupported: '这扇窗所在的设备是通过家里的电脑连进来的，暂时还跳不到某一条；先打开到了最新的地方，以后会补上。',
  'home-group': '这条在这台连上家以前的群里。连上家以后这台的群换成了家里的群，暂时跳不到那条；先打开了家里的群。',
};

export function JumpFailureCard({ failure, onDismiss }) {
  if (!failures[failure]) return null;
  return <div className="search-jump-card" role="status"><span>{failures[failure]}</span><CloseButton iconSize={12} aria-label="收起" onClick={onDismiss} /></div>;
}

const dayOf = value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` : '';
};

function readingNote(hit, group, sessionId) {
  if (group) return `你在看以前的消息 · ${messageTime(hit.ts) ?? ''}`;
  return hit.localSessionId && sessionId && hit.localSessionId !== sessionId ? `你在看以前的会话 · ${dayOf(hit.ts)}` : null;
}

export default function SearchJumpNotices({ jump, segment, group, sessionId, collected, onLatest }) {
  const reading = segment && jump?.hit ? readingNote(jump.hit, group, sessionId) : null;
  return <>
    {collected && jump?.fromSearch && <div className="search-jump-bar" role="status">这扇副窗已收起。现在只是打开看，不会叫醒它。</div>}
    {reading && <div className="search-jump-bar" role="status"><span>{reading}</span>{!jump.archived && <Button variant="ghost" size="compact" onClick={onLatest}>回到最新</Button>}</div>}
  </>;
}
