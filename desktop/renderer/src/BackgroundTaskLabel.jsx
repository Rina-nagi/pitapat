import React from 'react';

export default function BackgroundTaskLabel({ task }) {
  return <span className="background-task-kind">{task.kind === 'bash' || task.kind === 'pi'
    ? 'background' : task.subagentType || 'agent'}</span>;
}
