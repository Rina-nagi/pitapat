import useBaseCrew, { createDeviceClient as createBaseClient } from './white-surfaces-fixture.mjs';
import { threadReads } from './thread-reads-fake.mjs';
export { bridge, devices, deviceSource, useHomeGroup, createWebDeviceSource } from './white-surfaces-fixture.mjs';

const projects = [{ id: 'sample', name: '合成项目', repos: [] }];
const threads = [
  { name: '整理项目首页', project: 'sample', kind: 'main', status: 'building', holder: '', goal: '让三个入口都能直接看见内容', next: '确认页面与按钮', progress: { done: 1, total: 3, current_idx: 2 } },
  { name: '窄屏样张', project: 'sample', kind: 'branch', status: 'building', holder: '合成鼠', progress: { done: 1, total: 2, current_idx: 2 } },
  { name: '讨论入口', project: 'sample', kind: 'main', status: 'discussing', holder: '', next: '先让入口一眼可见', progress: { done: 0, total: 0 } },
];
const asks = [{ id: 1, thread: threads[0].name, project: 'sample', text: '这个入口放在首页可以吗？', asked_by: 'primary', asked_at: '2026-10-26T15:55:11Z', state: 'replied', reply: { to: 'primary', cc: [], text: '可以，保留原有回复入口。' } }];
const map = { project: 'sample', progress: { done: 0, total: 1 }, items: [{ id: 1, text: '项目入口', done: false, threads: [threads[0]], children: [] }] };
const reads = {
  threads, maps: { sample: map },
  watches: [{ id: 1, owner: 'primary', thread: threads[0].name, waiting_for: '确认样张后继续', fire_at: '2026-10-27T15:00:00Z', state: 'stopped', ended_why: 'unwatched' }],
  plans: Object.fromEntries(threads.map(thread => [thread.name, [{ text: '确认入口', done: true }, { text: '核对按钮' }, { text: '看双端样张' }]])),
};
const queue = [{ parent: 'primary', workspace: 'desk', thread: threads[0].name, count: 2, since: '2026-10-26T15:58:11Z' }];
window.boardSummaryFixture = { initialStorage: localStorage.length, calls: [] };
export default function useCrew(client, selected) {
  return { ...useBaseCrew(client, selected), sideWindows: [], sideWindowQueued: queue, sideWindowWorkspaces: [{ workspace: 'desk', awake: 0, max: 4 }], refreshSideWindows: async () => {} };
}
export function createDeviceClient(source, id) {
  const client = createBaseClient(source, id), base = client.api;
  client.api = async (route, options) => {
    window.boardSummaryFixture.calls.push(route);
    if (route === '/api/projects/candidates') throw Object.assign(Error('只读样张'), { status: 409 });
    if (route === '/api/projects') return projects;
    if (route === '/api/asks') return { asks };
    if (route === '/api/asks/recipients') return { recipients: [{ id: 'primary', name: '合成鼠' }] };
    if (route === '/api/main-agent') return { workspace: 'desk', configured: true, window: 'primary' };
    const read = threadReads(reads, route);
    if (read !== undefined) return read;
    if (route.startsWith('/api/threads/')) {
      const name = decodeURIComponent(route.split('/')[3]), thread = threads.find(item => item.name === name);
      return { ...thread, plan: [{ text: '确认入口', done: true }, { text: '核对按钮' }, { text: '看双端样张' }], asks, branches: [threads[1]], orders: [], log: [], settled: '三格都能进入内容页', discussion_log_count: 0 };
    }
    return base(route, options);
  };
  return client;
}
