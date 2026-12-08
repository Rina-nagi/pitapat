import React from 'react';
import Button from '../src/Button.jsx';

export default function WorkspaceSettingsLink({ workspace, onOpen }) {
  if (!workspace) return null;
  const name = workspace.displayName || workspace.id;
  return <div className="mobile-window-workspace"><span><strong>所属工作区</strong> · {name}</span><Button variant="ghost" size="compact" aria-label={`${name} 的工作区设置`} onClick={() => onOpen(workspace.id)}>工作区设置 ›</Button></div>;
}
