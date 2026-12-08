import React from 'react';
import { createRoot } from 'react-dom/client';
import ApprovalCard from '../src/ApprovalCard.jsx';
import MeetingApprovalCard from '../src/MeetingApprovalCard.jsx';
import ActivityIndicator from '../src/ActivityIndicator.jsx';
import SegmentedControl from '../src/SegmentedControl.jsx';
import Button from '../src/Button.jsx';
import MobileIconButton from '../src/MobileIconButton.jsx';
import JumpToLatest from '../src/JumpToLatest.jsx';
import LoginExpiryBanner from '../src/LoginExpiryBanner.jsx';
import Dialog from '../src/Dialog.jsx';
import Field from '../src/Field.jsx';
import Icon from '../src/Icon.jsx';
import MobilePush from '../mobile/MobilePush.jsx';
import MobileHistory from '../mobile/MobileHistory.jsx';
import MobileWelcome from '../mobile/MobileWelcome.jsx';
import DeviceConnectionStatus from '../src/DeviceConnectionStatus.jsx';
import FilePreview from '../src/FilePreview.jsx';
import FileTabContent from '../src/FileTabContent.jsx';
import FileBrowser from '../src/FileBrowser.jsx';
import HomeAttachment from '../src/HomeAttachment.jsx';
import ModelControls from '../src/ModelControls.jsx';
import MobileBoard from '../mobile/MobileBoard.jsx';
import { threadReads } from './thread-reads-fake.mjs';

const noop = () => {}, request = { requestId: 'sample', title: '读取合成说明', tool: 'read', input: { path: '/synthetic/readme.md' } };
const client = { revision: () => 1, subscribe: () => noop, api: async () => ({ models: [], enabled: false, publicKey: 'synthetic' }) };
const fileClient = { revision: () => 1, fileService: { locations: async () => [{ id: 'sample', name: '样张目录' }], directory: async () => { throw Error('Synthetic read failure'); }, file: async () => { throw Error('Synthetic read failure'); } }, projectService: { list: async () => [] } };
const tab = { key: 'sample-file', deviceId: 'sample', location: 'sample', path: 'sample.md', name: '合成文件' };
const history = { sessions: [{ localSessionId: 'sample-history', sessionId: 'old', title: '合成历史会话', runner: 'pi', lastActiveAt: '2026-11-01T00:00:00Z' }], nextCursor: null };
const crew = { api: async () => history, agents: { sample: { runner: 'pi', state: 'idle' } }, rooms: { sample: {} }, changeSession: async () => true };

export function mountFrameGallery() {
  const query = new URLSearchParams(location.search), kind = query.get('case'), mobile = query.get('platform') === 'mobile';
  const meeting = { id: 'sample-meeting', requester: '示例鼠', members: [], topic: '一起看去框后的界面', status: 'pending' };
  const content = kind === 'approval' ? <><ApprovalCard request={request} name="示例鼠" onAnswer={noop} /><ApprovalCard request={{ ...request, requestId: 'resolved', decision: 'allow' }} name="示例鼠" /><MeetingApprovalCard request={meeting} onAnswer={noop} /><MeetingApprovalCard request={{ ...meeting, status: 'approved' }} /></>
    : kind === 'controls' ? <><SegmentedControl aria-label="分段切换"><Button aria-pressed>当前项</Button><Button aria-pressed={false}>另一项</Button></SegmentedControl><ActivityIndicator activity={{ id: 'sample', startedAt: Date.now(), word: 'Thinking', phase: 'thinking', tools: [] }} /><div className="jump-latest-dock"><JumpToLatest count={2} onJump={noop} /></div><MobileIconButton label="记录" caption="记录"><Icon name="time" /></MobileIconButton><LoginExpiryBanner name="示例鼠" login={{ needed: true }} mobile={mobile} canRelogin onRelogin={noop} /><Field label="输入框边界保留" /><Button>次要操作描边保留</Button></>
    : kind === 'dialog' ? <Dialog title="没有底部按钮的弹窗" titleId="empty-dialog" closeLabel="关闭样张" onCloseRequest={noop}><p>正文保留；不应出现空底栏。</p><Field label="输入" /></Dialog>
    : kind === 'dialog-actions' ? <Dialog title="有底部按钮的弹窗" titleId="actions-dialog" onCloseRequest={noop} actions={<Button>完成</Button>}><p>真操作仍在底栏里。</p></Dialog>
    : kind === 'history-confirm' ? <MobileHistory crew={crew} selected="sample" connected onChangeSession={noop} switching={false} confirmNew />
    : kind === 'welcome-pair' ? <MobileWelcome session={{ phase: 'welcome', standalone: true }} onPair={noop} />
    : kind === 'board-lines' ? <MobileBoard api={async route => route === '/api/asks' ? { asks: [] } : route === '/api/asks/recipients' ? { recipients: [] } : route.startsWith('/api/threads') ? threadReads({ threads: [{ name: '合成主线', kind: 'main', space: 'public', status: 'building', next: '样张，不执行', progress: { done: 1, total: 2 } }] }, route) : []} crew={{ sideWindows: [] }} active tab="threads" revision={1} undelivered={{}} onTab={noop} onOpenThread={noop} onReply={noop} />
    : kind === 'model' ? <ModelControls client={client} runner="pi" provider="sample" capabilities={{ modelSelection: true, modelRequired: true }} model="sample-model" effort="low" ready mobile onSave={noop} />
    : kind === 'file-modes' ? <FilePreview file={{ type: 'text', name: 'sample.md', content: '# 合成文档' }} />
    : kind === 'file-error' ? <FileBrowser deviceId="sample" files={fileClient.fileService} projects={fileClient.projectService} connected projectsReady readOnly />
    : kind === 'file-offline' || kind === 'file-read-error' ? <FileTabContent tab={tab} client={fileClient} connected={kind === 'file-read-error'} capabilities={[]} onClose={noop} onPersistable={noop} onRetryDevice={noop} />
    : kind === 'home-attachment' ? <HomeAttachment attachment={{ name: '合成附件.txt', url: '/synthetic/attachment' }} client={{ readHomeAttachment: async () => new Blob(['synthetic']) }} />
    : kind === 'connection' ? <><div className="mobile-connection"><p>连不上家里那台</p><button onClick={noop}>再试一次</button></div><DeviceConnectionStatus device={{ id: 'sample', kind: 'ssh', state: 'offline', reason: 'needs_key', sshTarget: 'synthetic-host', enabled: true }} expanded onRetry={noop} /></>
    : kind.startsWith('push-') ? <MobilePush client={client} connected /> : null;
  createRoot(document.getElementById('root')).render(kind === 'welcome-pair' ? content : <main className={mobile ? 'mobile-shell' : ''}><div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 20, overflow: 'auto', minHeight: 0 }}>{content}</div></main>);
}
