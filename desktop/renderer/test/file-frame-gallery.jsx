import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ImportDialog from '../src/ImportDialog.jsx';
import ImportFlow from '../src/ImportFlow.js';
import FileBrowser from '../src/FileBrowser.jsx';
import DocumentRenderer from '../src/DocumentRenderer.jsx';
import SidebarCreateDialog from '../src/SidebarCreateDialog.jsx';
import WindowRow from '../src/WindowRow.jsx';
import { brainLabel } from '../src/brainLabel.js';
import WindowSettings from '../src/WindowSettings.jsx';
import MobileHistory from '../mobile/MobileHistory.jsx';
import { loginImportScene } from './login-import-scenes.mjs';
import document from './file-frame-document.md';
import { kind, mobile, crew, noop } from './file-frame-fixture.mjs';
import { threePaneStyle } from '../src/threePaneLayout.js';

const files = { locations: async () => [{ id: 'projects', name: '项目' }], directory: async () => ({ entries: ['壳子', '蘑菇游戏厅', '样张项目'].map(name => ({ name, kind: 'directory' })) }) };
const projects = { list: async () => [], create: async () => { throw Error('合成样张不会创建项目'); } };
function ImportScene() {
  const [scene] = useState(() => {
    const scene = loginImportScene(kind, null, ImportFlow);
    if (kind === 'import-conversations') scene.flow.patch({ items: Array.from({ length: 24 }, (_, i) => ({ uuid: 'item-' + i, title: `第 ${i + 1} 条会话 · 讨论项目下一步`, updatedAt: '2026-11-01T10:00:00Z', messageCount: 30 })), selected: ['item-1'], total: 24, offset: 24, plans: { 'item-1': { fits: false, compressCount: 20, keepCount: 10, compressCalls: 2 } } });
    if (kind === 'import-results') scene.flow.patch({ results: [{ id: 'ok', title: '第一条会话', kind: 'success', text: 'Imported.' }, { id: 'fail', title: '第二条会话', kind: 'error', text: '合成失败：导入未确认。' }, { id: 'unsupported', title: '第三条会话', kind: 'unsupported', text: '暂不支持此来源。' }] });
    return scene;
  });
  return <ImportDialog {...scene.props} flow={scene.flow} onClose={noop} />;
}
const historyCrew = { ...crew, api: async () => ({ ...crew.sessions.primary, nextCursor: null }) };
function Scene() {
  if (kind.startsWith('import-')) return <ImportScene />;
  if (kind === 'files' || kind === 'project-create') return <FileBrowser deviceId="local" files={files} projects={projects} connected projectsReady readOnly={mobile} />;
  if (kind === 'document') return <DocumentRenderer markdown={document} title="功能地图（真实文档节选）" />;
  if (kind === 'create-group') return <SidebarCreateDialog kind="group" connected onClose={noop} />;
  if (kind === 'brain-side') return <div className="desktop app-layout" style={threePaneStyle}><aside className="sidebar"><WindowRow id="sample" name="示例鼠 · 示例线" displayName="示例鼠" sideThread="示例线" brain={brainLabel({ runner: 'pi', provider: 'magpie', model: 'codearts/deepseek-v4.1-flash', effort: 'high' }, [{ id: 'magpie', name: 'magpie（码道）' }])} avatar="./assets/terminal-mouse.png" status="idle" onSelect={noop} onSaveAvatar={noop} onRename={noop} onArchive={noop} /></aside></div>;
  if (kind === 'rename') return <aside className="sidebar"><WindowRow id="sample" name="样鼠" displayName="样鼠" avatar="./assets/terminal-mouse.png" status="idle" onSelect={noop} onSaveAvatar={noop} onRename={noop} onArchive={noop} /></aside>;
  if (kind === 'history') return <MobileHistory crew={historyCrew} selected="primary" connected confirmNew onChangeSession={noop} switching={false} />;
  if (kind === 'permission') return <WindowSettings mobile name="样鼠" runner="pi" transport="local" launchReady permissions="ask" onSave={noop} onClose={noop} />;
  throw Error('Unknown file frame scene: ' + kind);
}
createRoot(window.document.getElementById('root')).render(mobile ? <div className="mobile-shell"><Scene /></div> : <div style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}><Scene /></div>);
