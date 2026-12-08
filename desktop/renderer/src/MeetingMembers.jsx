import React, { useState } from 'react';
import { EmptyState, ErrorState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { meetingMemberName } from './meetingRoomView.js';

export default function MeetingMembers({ meeting, roster, readOnly, onClose }) {
  const [member, setMember] = useState('');
  const room = meeting.room;
  const locked = !meeting.connected || !!meeting.pending || !!room.closing;
  const available = Object.entries(roster).filter(([id, agent]) => !room.members.includes(id) && agent.transport !== 'terminal');
  return <Dialog title="参会成员" titleId="meeting-members-title" closeLabel="关闭参会成员" onCloseRequest={onClose} actions={<Button onClick={onClose}>返回会议</Button>}>
    <p className="ui-dialog-description">按加入顺序轮流说话，新成员加到末尾。</p>
    <ol className="meeting-member-list">{room.members.map(id => <li key={id}><span>{meetingMemberName(id, roster)}</span>{!readOnly && <Button size="compact" disabled={locked} onClick={() => meeting.removeMember(id)}>移出</Button>}</li>)}</ol>
    {!room.members.length && <EmptyState>没有成员了，先加一只。</EmptyState>}
    {!readOnly && <div className="meeting-add-member"><Field as="select" label="添加成员" id="meeting-add-member" value={member} disabled={locked} onChange={event => setMember(event.target.value)}><option value="">选一只鼠</option>{available.map(([id, agent]) => <option key={id} value={id}>{agent.displayName || id.slice(0, 8)}</option>)}</Field><Button disabled={locked || !available.some(([id]) => id === member)} onClick={async () => { if (await meeting.addMember(member)) setMember(''); }}>加到末尾</Button></div>}
    {readOnly && <p className="meeting-note">增减成员请到电脑上操作。</p>}
    {meeting.actionError && <ErrorState>{meeting.actionError}</ErrorState>}
  </Dialog>;
}
