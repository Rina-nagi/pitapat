import React from 'react';
import IconButton from './IconButton.jsx';
import Icon from './Icon.jsx';
import Tooltip from './Tooltip.jsx';

export default function BoardSwitch({ mode, onChange }) {
  const terminal = mode === 'terminal', label = terminal ? '回到对话' : '切换到终端';
  return <Tooltip><IconButton className="conversation-menu-button" aria-label={label} aria-pressed={terminal} onClick={() => onChange(terminal ? 'conversation' : 'terminal')}><Icon name="console" size={15} /></IconButton></Tooltip>;
}
