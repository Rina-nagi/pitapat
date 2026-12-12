import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import LoginDialog from '@source/LoginDialog.jsx';
import LoginFlow from '@source/LoginFlow.js';

const longTopic = '很长的线程主题'.repeat(8).padEnd(64, '线');
const project = { id: 'project', name: '一个很长的项目名字用于检查下拉不会撑开对话框' };
const workspaces = [{ id: 'sample', displayName: '样鼠工作区', windows: ['sample'] }];
const windows = { sample: { displayName: '样鼠', runner: 'claude', launchReady: true } };
const device = { id: 'sample', kind: 'local', state: 'ready', enabled: true, capabilities: ['login'] };
let root;
function Fixture({ kind }) {
  const [visible, setVisible] = useState(true), [notice, setNotice] = useState('');
  const [flow] = useState(() => {
    const row = { workspace: 'sample', mainWindow: kind === 'no-main' ? null : 'sample', threads: [{ name: longTopic, project: project.id }], recentProject: project.id,
      canOpen: { main: kind === 'no-main' ? { ok: true } : { ok: false, code: 'main_window_exists', error: '已经有主窗：样鼠；可以选择副窗，沿一条主题继续工作。' }, side: { ok: true } } };
    const sides = kind === 'existing-side' ? [{ id: 'existing', workspace: 'sample', side: { parentThread: longTopic, collected: true } }] : [];
    if (['side-blocked', 'both-blocked'].includes(kind)) row.canOpen.side = { ok: false, code: 'home_identity_pending', error: '这个工作区还没有家里身份' };
    if (kind === 'side-blocked') row.canOpen.main = { ok: true };
    if (kind === 'no-threads') row.threads = [];
    row.threads.push(...(kind === 'no-threads' ? [] : [{ name: '供筛选排除的另一条线', project: project.id }]));
    if (kind === 'legacy') delete row.canOpen;
    const record = { requests: [], projectWrites: [], closed: 0, selected: [], initialStorage: window.openingInitialStorage }; window.openingScene = record;
    const client = { deviceId: device.id, device: () => device, revision: () => 1, subscribe: () => () => {}, api: async (route, options) => {
      record.requests.push(route);
      if (route === '/api/projects?archived=all') {
        if (kind === 'readonly') throw Object.assign(Error('这一版不在 App 里建'), { status: 409 });
        if (kind === 'project-error') throw Object.assign(Error('暂时读不到项目'), { status: 503 });
        return [project, { id: 'archived-project', name: '已归档项目', archived: true }];
      }
      if (route.startsWith('/api/projects/prefix-suggestion')) return { prefix: 'NP' };
      if (route === '/api/projects' && options?.method === 'POST') {
        record.projectWrites.push(options.body);
        if (window.rejectProjectCreate) throw Object.assign(Error('prefix_taken'), { status: 409, suggestion: 'NPZ' });
        return { id: 'created-project', name: options.body.name, prefix: options.body.prefix };
      }
      if (route === '/api/window-open-options') return { workspaces: [row] };
      if (route.startsWith('/api/side-windows?thread=')) return { sides: sides.filter(item => item.side.parentThread === decodeURIComponent(route.slice('/api/side-windows?thread='.length))) };
      if (route === '/api/projects') return [project];
      throw Error('Unexpected sample route ' + route);
    } };
    const transport = { subscribe: () => () => {}, providers: async () => ({ providers: [{ id: 'claude', name: 'Claude', installed: true, authTypes: ['oauth'], loggedIn: true }, ...kind === 'kiro-effort' ? [{ id: 'kiro', name: 'Kiro', installed: true, authTypes: ['oauth'], loggedIn: true }] : []] }), cancel: async () => ({ ok: true }) };
    const value = new LoginFlow({ client, transport, workspaces, windows, workspaceId: 'sample', windowId: kind.startsWith('settings-') ? 'sample' : '', onCompleted: id => record.selected.push(id), onClosed: () => { record.closed++; setVisible(false); }, onWarning: setNotice, onResumeSideWindow: async () => ({ ok: true }) });
    window.openingFlow = value;
    return value;
  });
  return <>{notice && <div className="live-notice" role="status">{notice}</div>}{visible && <LoginDialog flow={flow} workspaces={workspaces} windows={windows} skipDevice onClose={() => setVisible(false)} />}</>;
}
window.mountOpening = kind => {
  const host = document.createElement('div'); document.querySelector('.desktop:not([hidden])').appendChild(host); root = createRoot(host); root.render(<Fixture kind={kind} />);
};
window.prepareOpening = kind => {
  const flow = window.openingFlow;
  if (['existing-line', 'existing-side'].includes(kind)) {
    flow.opening.set('topicMode', 'existing');
    flow.opening.set('topicChoice', `thread:${longTopic}`);
    flow.opening.set('topicFilter', '很长的线程主题');
  }
  if (['new-topic', 'readonly'].includes(kind)) {
    flow.opening.set('topic', '新主题：把今天的想法做成可以运行的东西');
    if (kind === 'readonly') flow.opening.set('topicProject', '');
  }
  if (kind === 'settings-launch') flow.update({ step: 3, provider: 'claude', authType: 'oauth' });
  if (kind === 'kiro-effort') flow.update({ step: 3, connectionMethod: 'account', provider: 'kiro', authType: 'oauth',
    model: 'claude-opus-5.5', effort: 'low', allowPoints: true,
    models: [{ id: 'claude-opus-5.5', name: 'claude-opus-5.5', thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }] });
  if (['rejected', 'queued'].includes(kind)) {
    flow.update({ step: 3, provider: 'claude', authType: 'oauth', busy: true }); flow.loginId = 'sample-login'; flow.loginPurpose = 'window';
    flow.event(kind === 'rejected' ? { type: 'login_error', loginId: 'sample-login', code: 'window_failed', window: { code: 'home_identity_pending', error: '工作区还没有家里身份，暂时不能开副窗。' } } : { type: 'login_completed', loginId: 'sample-login', queued: true, workspaceId: 'sample', thread: longTopic });
  }
};
