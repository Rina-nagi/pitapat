import React from 'react';
import ContextUsage from '../src/ContextUsage.jsx';
import { useAgentControls } from '../src/useAgentControls.jsx';

export default function MobileAgentControls(props) {
  const { model, buttons } = useAgentControls(props);
  return <div className="mobile-agent-controls">
    <p className="mobile-agent-context">{props.room?.context ? <ContextUsage context={props.room.context} label="上下文" /> : '上下文 —'}</p>
    {model}
    <div className="mobile-agent-buttons">{buttons}</div>
  </div>;
}
