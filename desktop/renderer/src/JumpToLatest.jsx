import React from 'react';
import MobileIconButton from './MobileIconButton.jsx';
import Icon from './Icon.jsx';
import './jump-to-latest.css';

export default function JumpToLatest({ count = 0, onJump }) {
  const label = count > 0 ? `回到最新，${count} 条新消息` : '回到最新';
  return <MobileIconButton label={label} onClick={onJump} className="jump-latest-button">
    <Icon name="chevron" size={20} />
    {count > 0 && <span className="jump-latest-badge" aria-hidden="true">{count}</span>}
  </MobileIconButton>;
}
