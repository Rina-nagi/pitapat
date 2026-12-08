import { crew, devices, createDeviceClient as create } from './device-frame-fixture.mjs';
export { bridge, devices, deviceSource, useHomeGroup, createWebDeviceSource, noop } from './device-frame-fixture.mjs';
export const tasks = ['核对文件入口', '检查异常状态', '检查手机布局'].map((description, index) => ({ taskId: `sample-${index}`, runId: `run-${index}`, sessionId: 'sample-session', kind: 'agent', subagentType: 'fork', description, status: 'running', lastActivity: '正在读取合成资料' }));
for (const device of devices) device.capabilities = ['login', 'files-anywhere', 'file-preview'];
crew.agents.primary.displayName = '开发窗口';
crew.rooms.primary = { ...crew.rooms.primary, disconnected: false, state: 'idle', localSessionId: 'sample-local', backgroundTasks: { sessionId: 'sample-session', tasks }, messages: [
  { id: 'thought', role: 'assistant', name: '开发窗口', text: '', phase: 'streaming', traces: [{ id: 'thought-one', type: 'thought', status: 'running', startedAt: '2026-10-26T16:00:00Z', text: '先核说明、标签和键盘焦点，再保留真正的内容边界。' }] },
  { id: 'finished', backgroundTask: { ...tasks[0], action: 'finished', status: 'completed' } },
] };
export const fontOrder = { id: 'FONT-001', title: '合成样张：字号与阅读', status: 'in_progress', assignee: 'primary', description: '这份描述只验证真实组件的长文字换行，不读取任何真实项目资料。', next: '继续核对辅助字与窄窗阅读', blocked_by: '等合成资料', plan: [{ text: '核对长文字、辅助说明与窄窗阅读', done: false }], logs: [], timeline: [{ ts: '2026-11-06', status: 'in_progress', comment: '开始合成检查' }] };
export const orderStates = ['assigned', 'in_progress', 'submitted', 'closed'];
export const sampleOrders = Array.from({ length: 120 }, (_, index) => ({
  id: `PAGE-${String(index + 1).padStart(3, '0')}`,
  title: `合成工单第 ${index + 1} 张：核对右栏列表一页一页取`,
  status: orderStates[index % orderStates.length], assignee: 'primary',
  created_at: `2026-11-06 ${String(23 - Math.floor(index / 60)).padStart(2, '0')}:${String(59 - (index % 60)).padStart(2, '0')}:00`,
}));
const sampleLogs = Array.from({ length: 120 }, (_, index) => ({ id: index + 1, ts: `2026-11-06 10:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`, agent_name: 'primary', action: 'comment', detail: `合成留言第 ${index + 1} 条` }));
const sampleTimeline = Array.from({ length: 60 }, (_, index) => ({ ts: '2026-11-06', status: 'in_progress', comment: `合成流转第 ${index + 1} 条` }));
function olderPage(rows, cursor) {
  const older = cursor ? rows.filter(row => Number(row.id ?? 0) < Number(cursor)) : rows;
  return { page: older.slice(-50), older: older.length };
}
export function sampleOrderPage(query) {
  const start = Number(query.get('cursor') || 0), limit = Number(query.get('limit') || 50);
  return { orders: sampleOrders.slice(start, start + limit), nextCursor: start + limit < sampleOrders.length ? String(start + limit) : null };
}
export function sampleOrderDetail(id, query) {
  const logs = olderPage(sampleLogs, query.get('logs_cursor'));
  const end = Math.min(Number(query.get('timeline_cursor') || sampleTimeline.length), sampleTimeline.length);
  const start = Math.max(0, end - 50);
  const row = sampleOrders[Number(id.slice(-3)) - 1] ?? sampleOrders[0];
  return { ...row, id: row.id, description: '合成单详情：留言和流转各只取最新一页。', brain: null,
    logs: logs.page, logs_count: sampleLogs.length, logs_cursor: logs.older > 50 ? String(logs.page[0].id) : null,
    timeline: sampleTimeline.slice(start, end), timeline_count: sampleTimeline.length, timeline_cursor: start > 0 ? String(start) : null };
}

export default function useCrew(client, selected) {
  const kind = new URLSearchParams(location.search).get('case');
  const orders = kind?.startsWith('orders-') ? sampleOrders : kind?.startsWith('fonts-inspector') ? (kind.endsWith('-empty') ? [] : [fontOrder]) : crew.orders;
  return { ...crew, approvalStream: selected, orders };
}
export function createDeviceClient(source, id = 'local') {
  const client = create(source, id), api = client.api;
  client.device = () => ({ ...devices[0], id, kind: id === 'home' ? 'web' : 'local' });
  client.fileService = {
    preview: async () => ({ url: new URL('./preview.html', location.href).href }),
    file: async (_location, path) => ({ name: path, type: 'text', content: '合成文件正文', size: 18, returnedBytes: 18 }),
  };
  client.api = async (route, options) => {
    const frameCase = new URLSearchParams(location.search).get('case') || '';
    if (route === '/api/orders/meta/states') return { states: frameCase.startsWith('fonts-inspector') ? ['in_progress'] : orderStates };
    if (route.startsWith('/api/orders?')) {
      if (frameCase.startsWith('fonts-inspector')) return { orders: frameCase.endsWith('-empty') ? [] : [fontOrder], nextCursor: null };
      return sampleOrderPage(new URLSearchParams(route.split('?')[1] || ''));
    }
    const pageOrder = /^\/api\/orders\/(PAGE-\d+)/.exec(route);
    if (pageOrder) return sampleOrderDetail(pageOrder[1], new URLSearchParams(route.split('?')[1] || ''));
    if (route.startsWith('/api/orders/FONT-001')) return { ...fontOrder, logs: [], logs_count: 0, logs_cursor: null, timeline_count: fontOrder.timeline.length, timeline_cursor: null };
    if (route.includes('/background-tasks/')) return { ...tasks[0], sessionId: 'sample-session', text: null, steps: [{ type: 'prompt', text: '核对文件入口', tool: null }, { type: 'tool', text: '保留原始输出和真实失败提示。', tool: 'Read' }], truncated: false };
    return api(route, options);
  };
  return client;
}
export const client = createDeviceClient(null, 'home');
