import React from 'react';
import ProjectDiscoverySettings from './ProjectDiscoverySettings.jsx';

export default function BoardSettings({ discovery }) {
  return <div className="board-settings">
    <div className="section-head">
      <div><h2>项目发现设置</h2><p className="muted">管理查找项目的位置。</p></div>
    </div>
    <div className="settings-grid">
      <ProjectDiscoverySettings discovery={discovery} />
      <div className="board-callout">在这里设置项目发现，查找已有项目。</div>
    </div>
  </div>;
}
