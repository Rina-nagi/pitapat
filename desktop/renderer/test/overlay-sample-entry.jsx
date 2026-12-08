import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import RenameDialog from '../src/RenameDialog.jsx';
import ArchiveDialog from '../src/ArchiveDialog.jsx';
import ProjectCreateDialog from '../src/board/ProjectCreateDialog.jsx';
import ProjectEditDialog from '../src/board/ProjectEditDialog.jsx';
import ProjectArchiveDialog from '../src/board/ProjectArchiveDialog.jsx';
import AskReplyDialog from '../src/board/AskReplyDialog.jsx';
import { useSubmit, useSubmitEach } from '../src/useSubmit.js';
import { MeetingRequestEditor } from '../src/MeetingApprovalCard.jsx';
import WindowRow from '../src/WindowRow.jsx';
import GroupMemberMenu from '../src/GroupMemberMenu.jsx';

const agents = { sample: { displayName: '示例助手' }, partner: { displayName: '示例伙伴' } };
const project = { id: 'sample-project', name: '小桌子的样张项目', prefix: 'SP' };
const request = { id: 'sample-meeting', requester: 'sample', members: ['sample', 'partner'], topic: '一起确认弹窗的阅读与操作体验', status: 'pending' };
const ask = { id: 'sample-ask', text: '下一步先做哪一页？\n请确认后，再开始下一段工作。', asked_by: 'sample', thread: '界面对齐', project: 'sample-project' };
let root, serial = 0;

function Fixture({ kind, options, state }) {
  const [visible, setVisible] = useState(true), replySubmit = useSubmitEach(), meetingSubmit = useSubmit(), archiveSubmit = useSubmitEach();
  window.removeOverlay = () => setVisible(false);
  const close = () => { state.closed++; setVisible(false); };
  const write = async (...args) => {
    state.writes.push(args);
    const result = await new Promise(resolve => { window.resolveOverlay = () => resolve({ ...project, undelivered: [] }); });
    state.receipts++;
    return result;
  };
  const api = async (route, payload) => {
    if (route === '/api/asks/recipients') return { recipients: Object.entries(agents).map(([id, agent]) => ({ id, name: agent.displayName })) };
    if (route.startsWith('/api/projects/prefix-suggestion')) return { prefix: 'SP' };
    return write(route, payload);
  };
  if (!visible) return null;
  const shared = { onClose: close };
  if (kind === 'rename') return <RenameDialog {...shared} name="示例助手" onSave={write} returnFocusRef={options.returnTarget ? { current: options.returnTarget } : undefined} />;
  if (kind === 'archive') return <ArchiveDialog name="示例助手" onClose={() => { if (!archiveSubmit.isPending('archive')) close(); }} onConfirm={() => !options.busy && archiveSubmit.run('archive', () => write(), { onSuccess: close })} busy={!!options.busy} saving={archiveSubmit.isPending('archive')} error={null} />;
  if (kind === 'project-create') return <ProjectCreateDialog {...shared} api={api} initial={{ name: project.name, repo: '/sample/project' }} projects={[]} homeDir="/sample" onCreated={close} />;
  if (kind === 'project-edit') return <ProjectEditDialog {...shared} api={api} project={project} field="name" projects={[]} onSaved={close} />;
  if (kind === 'project-archive') return <ProjectArchiveDialog {...shared} api={api} project={project} onSaved={close} />;
  if (kind === 'meeting-edit' || kind === 'meeting-reject') return <MeetingRequestEditor {...shared} request={request} agents={agents} mode={kind === 'meeting-reject' ? 'reject' : 'edit'} disabled={false} saving={meetingSubmit.pending} error={meetingSubmit.error} onSubmit={payload => meetingSubmit.run(() => write(payload))} />;
  if (kind === 'ask-reply') return <AskReplyDialog {...shared} api={api} submit={replySubmit} ask={options.long ? { ...ask, text: ask.text.repeat(60) } : ask} projectName={project.name} onSent={close} onConflict={() => state.conflicts++} />;
  if (kind === 'window-menu') return <WindowRow id="overlay-window" name="示例助手" displayName="示例助手" avatar="./assets/dashboard-mascot.png" status={options.busy ? 'busy' : 'idle'} model="示例模型" onSelect={() => state.selections++} onSaveAvatar={write} onRename={write} onArchive={write} />;
  if (kind === 'group-menu') return <GroupMemberMenu name="示例伙伴" status={options.busy ? 'busy' : 'idle'} onRename={write} onArchive={write}><span>示例伙伴</span></GroupMemberMenu>;
  throw Error('Unknown overlay fixture: ' + kind);
}

window.mountOverlay = (kind, options = {}) => {
  if (!root) {
    const host = document.createElement('div'); host.id = 'overlay-fixture';
    host.style.display = 'contents';
    const parent = document.querySelector('.desktop:not([hidden]), .mobile-shell');
    if (!parent) throw Error('The real App must be mounted before the overlay fixture');
    parent.appendChild(host); root = createRoot(host);
  }
  const host = document.getElementById('overlay-fixture');
  Object.assign(host.style, kind.endsWith('-menu') ? { display: 'block', position: 'fixed', left: '60px', top: '150px', width: '220px' } : { display: 'contents', position: '', left: '', top: '', width: '' });
  const state = { closed: 0, writes: [], receipts: 0, conflicts: 0, selections: 0 };
  window.overlayState = state;
  root.render(<Fixture key={++serial} kind={kind} options={options} state={state} />);
};
window.clearOverlay = () => root?.render(null);
