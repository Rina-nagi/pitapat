import { deviceSurfaceData, deviceSurfaceClient, sampleTime } from './device-surface-data.mjs';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import { approvalSampleData } from './approval-sample-data.mjs';
import { sideIdentityHomeData } from './side-identity-sample-data.mjs';
import { projectSidebarApi, projectSidebarCrew } from './project-sidebar-fixture.mjs';

const kind = new URLSearchParams(location.search).get('case');
const data = deviceSurfaceData('device-connected');
data.sidebarProfile = data.profile;
data.profileSynced = true;
data.saveSidebarName = data.saveProfileName;
data.saveSidebarAvatar = data.saveProfileAvatar;
Date.now = () => Date.parse(sampleTime);
window.whiteSurfacesFixture = { initialStorage: localStorage.length };
data.rooms.primary = { ...data.rooms.primary, messages: approvalSampleData('process-expanded').rooms.sample.messages, todo: { sessionId: 'synthetic-session', items: [{ title: '确认内容页白底', status: 'done' }, { title: '检查键盘焦点和文件图标', status: 'in_progress' }, { title: '核手机顶部安全区', status: 'pending' }] } };
data.sessions.primary = { sessions: [] };
const projectApi = kind === 'project' ? projectSidebarApi().api : null;
if (projectApi) {
  const { agents, avatars, workspaces, sideWindows } = projectSidebarCrew();
  Object.assign(data, { agents, avatars, workspaces, sideWindows });
}
if (kind === 'file-preview') data.rooms.primary.messages.push({ id: 'file', role: 'assistant', name: '示例助手', date: sampleTime, text: '[查看合成文件](/sample/说明.md)' });
export default function useCrew(client, selected) { return { ...data, approvalStream: selected }; }
export const bridge = { onOpenVoiceSettings: () => () => {}, navigateBrowser: async url => { window.whiteSurfacesFixture.openedLink = url; }, getBrowserState: async () => ({ url: 'about:blank', title: '' }), onBrowserState: () => () => {}, showBrowser: async () => {}, hideBrowser: async () => {}, setBrowserBounds: async () => {}, goBackBrowser: async () => {}, reloadBrowser: async () => {}, stopBrowser: async () => {} };
export const devices = [{ id: 'local', kind: 'local', name: '样张电脑', state: 'ready', enabled: true, capabilities: ['login'] }];
export const deviceSource = { devices: () => devices, subscribe: () => () => {}, localBridge: () => bridge, retry: async () => {} };
export function createDeviceClient(source, id = 'local') {
  const client = deviceSurfaceClient('device-connected', id, id === 'home' ? { ...devices[0], id, kind: 'web' } : devices[0], bridge);
  client.fileService = { locations: async () => [{ id: 'sample', name: '合成工作区' }], directory: async () => ({ entries: [{ name: '说明.md', kind: 'file', size: 120 }, { name: '界面.jsx', kind: 'file', size: 320 }, { name: '图片.png', kind: 'file', size: 900 }, { name: '目录', kind: 'directory' }, { name: '受限文件', kind: 'file', restricted: true }] }), file: async (location, file) => file.endsWith('.png') ? { name: '图片.png', type: 'image', encoding: 'base64', mimeType: 'image/png', content: SAMPLE_IMAGE } : { name: '说明.md', type: 'text', content: '# 合成文件\n只用来检查界面，不访问真实文件。' } };
  client.projectService = { list: async () => [] };
  client.readGroupNames = async () => ({ app: null, home: null });
  const api = client.api;
  client.api = async (route, options) => {
    if (projectApi && (/^\/api\/(projects|threads)\?/.test(route) || route === '/api/asks')) return projectApi(route, options);
    if (route === '/api/asks') return [];
    if (route === '/api/home-group/settings' && !options?.method) return { groups: { app: { senders: [], fallbackMinutes: null }, home: { senders: [], fallbackMinutes: null } } };
    if (kind === 'meeting' && route === '/api/meetings') return { meetings: [{ id: 'sample-room', topic: '白底合成会议', status: 'paused', members: ['primary'] }] };
    if (kind === 'meeting' && route === '/api/meetings/sample-room/history?limit=200') return { messages: [
      { id: 'meeting-human', role: 'user', content: '**提议**：核一下两端的排版。', ts: sampleTime, metadata: { sender: 'human' } },
      { id: 'meeting-assistant', role: 'assistant', content: '### 会议检查\n\n- 文字和列表都靠左\n- 路径和链接沿用聊天逻辑\n\n> 每行只说一件事\n\n```text\n会议室：只显示发言\n```\n\n[参考](https://example.test/meeting)', ts: sampleTime, metadata: { sender: 'primary' } },
    ] };
    return api(route, options);
  };
  return client;
}
const home = sideIdentityHomeData();
export function useHomeGroup() { return home; }
export function createWebDeviceSource() {
  const session = { phase: kind === 'welcome' ? 'welcome' : 'connected', revision: 1 };
  return { ...mobileSourceFixture(), devices: () => [{ ...devices[0], id: 'home', kind: 'web' }], session: () => session, subscribe: () => () => {}, start() {}, retry() {} };
}
