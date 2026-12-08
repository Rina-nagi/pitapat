import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ChatMessage from '../src/Conversation.jsx';
import Composer from '../src/Composer.jsx';
import MobileComposer from '../mobile/MobileComposer.jsx';
import TerminalBoard from '../src/TerminalBoard.jsx';
import TerminalWorkspace from '../src/TerminalWorkspace.jsx';
import Inspector from '../src/Inspector.jsx';
import BoardIdea from '../src/board/BoardIdea.jsx';
import ConversationHeader, { GroupMembers } from '../src/ConversationHeader.jsx';
import { brainLabel } from '../src/brainLabel.js';
import { sideWindowPresentation } from '../src/sideWindowPresentation.js';
import { threePaneStyle } from '../src/threePaneLayout.js';

const noop = () => {}, date = '2026-11-06T12:00:00Z';
const commands = async () => ({ known: true, commands: [{ name: 'help', description: '显示命令说明', execution: 'local' }, { name: 'compact', description: '整理上下文', execution: 'model' }] });
const orders = [{ id: 'SAMPLE-001', title: '合成工单：清理重复的边框', status: 'in_progress', assignee: 'sample' }, { id: 'SAMPLE-002', title: '确认必要的边界仍然可辨认', status: 'assigned', assignee: 'sample' }];
const plan = [{ text: '先读真实样式', done: true }, { text: '检查改前改后', done: false }];
const orderDetail = extra => ({ ...orders[0], ...extra, description: '合成数据，不调用真实工单。', plan, timeline: [{ ts: '2026-11-06', status: 'in_progress', comment: '合成流转，没有实际工单。' }], logs: [], logs_count: 0, logs_cursor: null, timeline_count: 1, timeline_cursor: null });
const api = async route => {
  if (route === '/api/orders/meta/states') return { states: [...new Set(orders.map(order => order.status))] };
  if (/^\/api\/orders\?/.test(route)) return { orders, nextCursor: null };
  if (route.startsWith('/api/orders/')) return orderDetail({});
  return null;
};
const agent = { runner: 'pi', model: 'synthetic', workDir: '/synthetic/workspace', state: 'idle' };
const turn = { durationMs: 42000, items: [{ id: 'read', type: 'tool', name: 'Read', input: '说明.md', output: '读取完成', status: 'done' }, { id: 'test', type: 'tool', name: 'Bash', input: '运行检查', output: '第一行\n第二行\n第三行', status: 'done' }] };
const live = { ...turn, items: [{ ...turn.items[0], status: 'running', startedAt: Date.now() }, { id: 'thought', type: 'thought', status: 'running', startedAt: Date.now(), text: '保留真实输入与输出的边界。' }] };
function Gallery() {
  const query = new URLSearchParams(location.search), kind = query.get('case'), mobile = query.get('platform') === 'mobile';
  const [value, setValue] = useState(kind === 'command' ? '/help' : '');
  const composer = { value, onChange: setValue, onSend: noop, onSendCommand: noop, onListCommands: commands, onAbort: noop, onAddFiles: () => '', onRemoveAttachment: noop };
  const message = { id: 'turn', name: '示例鼠', role: 'assistant', date, phase: kind === 'live' ? 'streaming' : 'done', turn: kind === 'live' ? live : turn };
  let content;
  const providers = [{ id: 'magpie', name: 'magpie（码道）' }];
  const brain = { runner: 'pi', provider: 'magpie', model: 'codearts/deepseek-v4.1-flash', effort: 'high' };
  if (['brain-side', 'brain-main', 'brain-unavailable'].includes(kind)) {
    const side = { id: 'sample', mouseName: '示例鼠', displayName: '示例鼠 · 示例线', side: { parentThread: '示例线' }, brain, effort: 'high' };
    const presentation = sideWindowPresentation(kind === 'brain-side' ? [side] : [], { id: 'sample', name: kind === 'brain-main' ? '示例鼠主窗' : side.displayName });
    content = <div className="desktop" style={{ ...threePaneStyle, minHeight: 120 }}><div className="windowbar"><header className="conversation-header"><ConversationHeader name={kind === 'brain-main' ? '示例鼠主窗' : side.displayName} presentation={presentation} brain={presentation.brain ? brainLabel({ ...presentation.brain, effort: presentation.effort }, providers) : undefined} avatar="./assets/terminal-mouse.png" status="idle" onRename={noop} onSaveAvatar={noop} /></header></div></div>;
  }
  else if (['brain-order', 'brain-order-default'].includes(kind)) content = <div className="desktop inspector-open" style={{ ...threePaneStyle, height: '100%', display: 'flex', justifyContent: 'flex-end' }}><Inspector workspaces={[]} sideWindows={[]} api={async route => /^\/api\/orders\?/.test(route) ? { orders: orders.slice(0, 1), nextCursor: null } : route === '/api/orders/meta/states' ? { states: [orders[0].status] } : orderDetail({ ...(kind === 'brain-order' ? { brain } : {}) })} providers={providers} open orders={orders.slice(0, 1)} refreshOrders={noop} onClose={noop} /></div>;
  else if (['tools', 'live'].includes(kind)) content = <div className={mobile ? 'mobile-messages' : 'conversation-content'}><ChatMessage message={message} collapseProcess={mobile} /></div>;
  else if (kind === 'flow') content = <div className={mobile ? 'mobile-messages' : 'conversation-content'}>{['process', 'retry', 'error'].map(kind => <ChatMessage key={kind} message={{ flow: { kind, text: kind === 'process' ? 'stderr · 进程正在读取合成内容' : kind === 'retry' ? '连接中断，正在重试' : '合成错误：请求没有成功', ts: date } }} />)}<ChatMessage message={{ delivery: true, text: '盯梢提醒已经送达' }} /><ChatMessage message={{ command: true, text: '/help', date }} /><ChatMessage message={{ commandOutput: { command: '/help' }, text: '这是保留边界的命令输出。' }} /></div>;
  else if (['command', 'drop', 'attachment'].includes(kind)) content = mobile ? <MobileComposer {...composer} connected name="示例鼠" /> : <Composer {...composer} recipient="示例鼠" attachmentsAllowed runner="pi" />;
  else if (['board-menu', 'board-drop'].includes(kind)) content = <TerminalBoard {...composer} mobile={mobile} name="示例鼠" agent={agent} room={{}} messages={[{ id: 'user', role: 'user', text: '确认欢迎框和用户行仍然保留', date }]} />;
  else if (['orders', 'plan'].includes(kind)) content = <div style={{ width: 360, height: '100%', display: 'flex', flexDirection: 'column' }}><Inspector workspaces={[]} sideWindows={[]} api={api} open orders={orders} refreshOrders={noop} onClose={noop} /></div>;
  else if (kind === 'idea') content = <BoardIdea thread={{ name: '合成讨论线', status: 'discussing', goal: '不改时间线的结构', plan }} api={api} workspaces={[]} agents={{}} sideWindows={[]} />;
  else if (kind === 'members') content = <GroupMembers agents={{ one: { ...agent, displayName: '同名鼠', model: 'model-a' }, two: { ...agent, displayName: '同名鼠', model: 'model-b' } }} connected onRename={noop} onArchive={noop} />;
  else if (kind === 'terminal-tabs') content = <TerminalWorkspace store={{ windows: new Map([['sample', { name: '合成终端', selected: 'first' }]]), tabs: new Map(['first', 'second'].map((key, index) => [key, { key, windowId: 'sample', label: `终端 ${index + 1}`, status: 'ended' }])), select: noop, close: noop, add: noop, hide: noop }} activeWindow="sample" Surface={() => <pre>隔离样张，不启动 shell。</pre>} />;
  return <main className={mobile ? 'mobile-shell' : ''} style={{ height: '100dvh', padding: mobile ? 0 : 24, display: 'flex', flexDirection: 'column', overflow: 'auto' }}>{content}</main>;
}
createRoot(document.getElementById('root')).render(<Gallery />);
