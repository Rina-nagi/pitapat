import { byteSize } from './byteSize.js';

export const docParts = [
  { key: 'system', title: '第一段', editor: 'SP 第一段', hint: '建议·人格：平常的说话方式和口味', failure: '开窗会失败' },
  { key: 'user', title: '第二段', editor: 'SP 第二段', hint: '建议·关于你：让TA认识你', failure: '开窗会失败' },
  { key: 'base', title: '第三段', editor: 'SP 第三段', hint: '只有 Claude 窗口带·cc自带提示词：默认用清理改写过的版本；跟着 App 更新', source: 'baseSource', failure: 'Claude 窗口会开不起来', claudeOnly: true },
  { key: 'mainAgent', title: '主 agent 提示词', editor: '主 agent 提示词', hint: '只有主 agent 工作区带：默认用 App 自带的；跟着 App 更新', source: 'mainAgentSource', failure: '主 agent 窗口会开不起来' },
  { key: 'claude', title: 'CLAUDE.md', editor: 'CLAUDE.md', hint: '建议·必须遵守的事；只有 Claude 窗口读', failure: 'Claude 窗口读不到它', claudeOnly: true },
  { key: 'agents', title: 'AGENTS.md', editor: 'AGENTS.md', hint: '工作用的手册；所有窗口都读', failure: 'Claude 以外的窗口会开不起来' },
];
export const INCLUDE_KEY = 'mainAgentInclude';
export const saveOrder = [...docParts.map(part => part.key), INCLUDE_KEY];
export const docSource = (snapshot, part) => (part.source ? snapshot?.[part.source] : undefined);
const root = workspaceId => `/api/workspaces/${encodeURIComponent(workspaceId)}/docs`;
export const readDocs = (client, workspaceId) => client.api(root(workspaceId));
export const readDoc = (client, workspaceId, key, source) => client.api(`${root(workspaceId)}/${key}${source === 'app' ? '?source=app' : ''}`);
export function saveDoc(client, workspaceId, key, pending) {
  const body = pending.kind === 'include' ? { include: pending.include } : { content: pending.content };
  return client.api(`${root(workspaceId)}/${key}`, pending.kind === 'clear' ? { method: 'DELETE' } : { method: 'PUT', body });
}
export function savedDocText(pending, saved) {
  if (pending.kind === 'include') return '已保存';
  return `已保存 · ${saved.backedUp ? '旧的已留底在 .mousecrew/doc-history/' : '没有旧内容需要留底'}`;
}
export const docBytes = content => new TextEncoder().encode(content).length;
export function docState(doc, part, source) {
  let label, choose = false, edit = false, clear = false, ordinary = false;
  const own = source === 'app' ? 'App 自带 · 跟着 App 更新' : '用的是你自己的';
  if (!doc) label = '正在读取…';
  else if (doc.symlink) label = '软链，是你自己链的，App 不替你改';
  else if (doc.state === 'not_file') label = `不是文件；${part.failure}，请去文件夹里挪走它`;
  else if (doc.state === 'unreadable') label = `读不到；${part.failure}`;
  else {
    choose = true; edit = true; clear = doc.state !== 'missing';
    ordinary = doc.state !== 'too_large' && !doc.pointer;
    if (['empty', 'missing'].includes(doc.state)) label = part.source ? own : '先空着';
    else if (doc.state === 'too_large') label = '超过 256 KiB，这里打不开；开窗照常用它';
    else label = `${part.source ? own : '已有'} · ${byteSize(doc.bytes)}`;
  }
  if (doc?.pointer) label += ' · 跟 AGENTS.md 是同一份';
  return { label, choose, edit, clear, ordinary };
}
export const CLAUDE_UNUSED = '这个工作区现在没有 Claude 窗口，用不上';
export const claudeUnused = (snapshot, part) => part.claudeOnly === true && snapshot?.usesClaude === false;
export function partState(snapshot, part) {
  const state = docState(snapshot?.docs[part.key], part, docSource(snapshot, part));
  if (!claudeUnused(snapshot, part)) return state;
  return { ...state, label: state.ordinary ? CLAUDE_UNUSED : `${CLAUDE_UNUSED} · ${state.label}`, unused: true };
}
export function mainAgentNote(snapshot, workspaceId) {
  const current = snapshot?.mainAgent;
  if (!snapshot || current?.workspace === workspaceId) return '';
  return `只有主 agent 工作区才带；${current ? `现在的主 agent 是「${current.name}」` : '现在还没有设主 agent'}`;
}
export function mainAgentSummary(snapshot, workspaceId) {
  if (snapshot.mainAgent?.workspace !== workspaceId) return '不带 · 这里现在还不是主 agent';
  if (snapshot.mainAgentInclude === false) return '不带 · 「带上」关着';
  if (snapshot.mainAgentInclude !== true) return '「带上」那份设置读不到；主 agent 窗口会开不起来';
  const part = docParts.find(item => item.key === 'mainAgent');
  return `带上 · ${docState(snapshot.docs.mainAgent, part, docSource(snapshot, part)).label}`;
}
export function docsError(error) {
  if (error?.code === 'workspace_not_found') return '工作区没了';
  if (error?.code === 'workspace_unavailable') return '文件夹不在了';
  if (error?.status === 404 && !error.code) return '那台设备的后台还没有这一块，先更新它';
  return error?.status && error.message ? error.message : '后台没连上，请检查连接后重试。';
}
export function selectedDocError(file) {
  if (file.type !== 'text') return '只能用文本文件';
  if (file.truncated || docBytes(file.content) > 256 * 1024) return '超过 256 KiB，用不了';
  if (!file.content.length) return '这份是空的；想空着点「先空着」';
  if (file.content.includes('\uFFFD')) return '这份文件里有读不出来的字（多半不是 UTF-8 编码），拷进来会变成乱码；先用编辑器另存成 UTF-8 再选，或者点「现在去写」把内容贴进去。';
  return '';
}
export function pendingDocText(pending) {
  if (pending.kind === 'clear' || pending.kind === 'include') return pending.label;
  return `${pending.label} · ${byteSize(docBytes(pending.content))}`;
}
export async function editorDocContent(client, workspaceId, part, doc, source, pending) {
  const { key } = part;
  if (pending?.kind === 'content') return pending.content;
  if (part.source && (pending?.kind === 'clear' || source === 'app')) return (await readDoc(client, workspaceId, key, 'app')).content;
  if (pending?.kind === 'clear' || ['missing', 'empty', 'too_large'].includes(doc.state)) return '';
  return (await readDoc(client, workspaceId, key, 'workspace')).content;
}
