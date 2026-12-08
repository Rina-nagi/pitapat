import React, { useEffect, useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import MobileConversation from '../mobile/MobileConversation.jsx';
import { MobileCrewGroup } from '../mobile/MobileGroups.jsx';
import WindowSettings from '../src/WindowSettings.jsx';
import '../src/theme.css';
import '../src/typography.css';
import '../src/conversation.css';
import '../src/message-selection.css';
import '../src/image-viewer.css';
import '../src/files.css';
import '../src/document.css';
import '../src/side-panel.css';
import '../src/approval.css';
import '../src/meeting-approval.css';
import '../mobile/page-transition.css';
import '../src/home-group.css';
import '../src/meeting-room.css';
import '../src/inspector.css';
import '../mobile/mobile.css';
import '../mobile/mobile-conversation.css';
import '../mobile/mobile-window.css';
import '../mobile/mobile-groups.css';
import '../mobile/mobile-dashboard.css';
import '../mobile/mobile-board.css';
import '../mobile/mobile-controls.css';
import '../mobile/mobile-files.css';

const avatar = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#ead9c3"/></svg>');
const scene = location.hash.slice(1);
const listeners = new Set(), emit = () => listeners.forEach(fn => fn());
const state = {
  draft: Array.from({ length: 60 }, (_, index) => `第${index + 1}行 草稿保留在原处`).join('\n'), running: true, revision: 1, chatKey: 0,
  name: 'long_window_name_'.repeat(12), model: 'sample-model', failSave: false, deferSave: false,
  attachments: [], adds: [], sends: [], aborts: [], saves: [], modelReads: [],
  messages: [
    { id: 'wide', role: 'assistant', text: '长链接：https://example.test/' + 'long-path-'.repeat(80), date: '2026-11-14T00:00:00.000Z' },
    { id: 'table', role: 'assistant', text: '| ' + Array.from({ length: 10 }, (_, index) => `column_${index}`).join(' | ') + ' |\n|' + Array(10).fill('---').join('|') + '|\n| ' + Array(10).fill('table_value').join(' | ') + ' |', date: '2026-11-14T00:00:01.000Z' },
    { id: 'code', role: 'assistant', text: '```txt\n' + 'a_long_code_identifier_'.repeat(30) + '\n```', date: '2026-11-14T00:00:02.000Z' },
    ...Array.from({ length: 12 }, (_, index) => ({ id: `text-${index}`, role: index % 2 ? 'user' : 'assistant', text: '这段消息应当完整换行，不被裁掉。'.repeat(5), date: '2026-11-14T00:00:03.000Z' })),
  ],
};
if (scene === 'sample-chat' || scene === 'attachments' || scene === 'stop') {
  state.name = '很长的窗口名字_long_name_'.repeat(2);
  state.messages = state.messages.slice(0, 3);
  state.messages[0] = { ...state.messages[0], text: '消息会完整换行，不裁掉长内容。长链接：https://example.test/' + 'long-path-'.repeat(8) };
  state.messages[2] = { ...state.messages[2], text: '```txt\n' + 'a_long_code_identifier_'.repeat(3) + '\n```' };
}
if (scene === 'attachments') {
  const canvas = document.createElement('canvas'); canvas.width = 96; canvas.height = 64;
  const paint = canvas.getContext('2d'); paint.fillStyle = '#e7def5'; paint.fillRect(0, 0, 96, 64); paint.fillStyle = '#786788'; paint.fillRect(20, 18, 56, 28);
  state.attachments = [{ id: 'image', file: new File([Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), char => char.charCodeAt(0))], '合成样图.png', { type: 'image/png' }) }, { id: 'file', file: new File(['合成文件，不含私人数据'], '继续添加前保留的长文件名.txt', { type: 'text/plain' }) }];
  state.draft = '文字和已有附件都保留，还可以点右侧＋继续添加。';
}
if (scene === 'stop') state.draft = '';
window.mobileProbe = { state, set: values => { Object.assign(state, values); emit(); } };
const client = { deviceId: 'fixture', revision: () => state.revision, key: (...parts) => parts.join(':'), api: async route => { state.modelReads.push(route); return { models: [{ id: 'sample-model', name: '示例模型' }, { id: 'other-model', name: '另一个型号' }] }; } };
const save = async values => {
  state.saves.push(values);
  if (state.failSave) throw Error('合成的保存失败');
  const result = state.deferSave ? await new Promise(resolve => { window.mobileProbe.resolveSave = resolve; }) : values;
  if (values.model !== undefined && !state.deferSave) { state.model = values.model; emit(); }
  return result;
};
const send = async () => { state.sends.push({ text: state.draft, attachments: state.attachments }); return true; };
const add = files => { state.adds.push(files.map(file => ({ name: file.name, type: file.type }))); return '已交给附件入口'; };
function Host() {
  const [, force] = useReducer(value => value + 1, 0);
  useEffect(() => { const render = () => force(); listeners.add(render); return () => listeners.delete(render); }, []);
  const crew = { agents: { one: { displayName: state.name, state: state.running ? 'busy' : 'idle' } }, rooms: { one: { state: state.running ? 'busy' : 'idle', messages: state.messages, disconnected: false, approvalsReady: true } }, avatars: { one: avatar }, profile: { name: '你', avatar }, transport: 'ready', approvalStream: 'one', group: [], agentsReady: true, meetingRequests: [], meetingRequestsReady: true,
    readOlder() {}, noteKeep() {}, answerApproval() {}, abort: id => { state.aborts.push(id); return new Promise(resolve => { window.mobileProbe.resolveAbort = resolve; }); } };
  const props = { client, connected: true, draft: state.draft, onChange: draft => window.mobileProbe.set({ draft }), onSend: send, pending: false, attachments: state.attachments, onAddFiles: add, onRemoveAttachment: id => window.mobileProbe.set({ attachments: state.attachments.filter(file => file.id !== id) }) };
  useEffect(() => {
    if (scene === 'settings-model') document.querySelector('[data-choice=model]')?.click();
    if (scene === 'settings-bottom') document.querySelector('.wake-message-setting')?.scrollIntoView({ block: 'end' });
  }, []);
  return <main className="mobile-shell">{scene.startsWith('settings') ? <WindowSettings mobile name="示例助手" runner="pi" transport="local" provider="sample-provider" capabilities={{ modelSelection: true, modelRequired: true, idleShutdown: true }} model={state.model} launchReady client={client} windowId="one" permissions="ask" localMcp kimiCu compactKind="work" lifetick={false} idleShutdown={false} wakeMessage="看看今天的计划" washRule={{ modes: ['tokens', 'compactions'] }} autoWash={{ enabled: true, by: 'tokens', limit: 300000 }} autoWashActive autoCompact autoCompactAvailable context={{ tokens: 16000, window: 128000, sessionBytes: 4200 }} quota={{ provider: 'sample-provider', windows: [{ minutes: 300, usedPercent: 12.5, resetsAt: '2026-11-14T06:00:00.000Z' }] }} speed={{ tokensPerSecond: 24, steps: 3 }} compactions={2} onSave={save} onClose={() => {}} /> : scene === 'group' ? <MobileCrewGroup {...props} crew={crew} name="工单群" /> : <MobileConversation key={state.chatKey} {...props} crew={crew} selected="one" />}</main>;
}
createRoot(document.getElementById('app')).render(<Host />);
