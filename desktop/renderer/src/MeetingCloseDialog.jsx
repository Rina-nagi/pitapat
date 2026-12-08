import React, { useState } from 'react';
import { useSubmit } from './useSubmit.js';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import { meetingMemberName } from './meetingRoomView.js';

export default function MeetingCloseDialog({ meeting, roster, onClose }) {
  const [scribe, setScribe] = useState('');
  const { pending, run } = useSubmit();
  const room = meeting.room;
  const busy = pending || meeting.pending === 'close';
  const close = () => { if (!busy) onClose(); };
  const submit = event => {
    event.preventDefault();
    if (pending || !meeting.connected || room.closing || !room.members.includes(scribe)) return;
    return run(() => meeting.finish(scribe), { onSuccess: finished => { if (finished) onClose(); } });
  };
  return <Dialog title="选一只鼠写纪要" titleId="meeting-close-title" closeLabel="取消结束会议" closeDisabled={busy} onCloseRequest={close} onSubmit={submit} actions={<><Button disabled={busy} onClick={close}>取消</Button><Button type="submit" variant="primary" busy={busy} disabled={!meeting.connected || !!room.closing || !!meeting.pending || !room.members.includes(scribe)}>请 TA 写纪要并结束</Button></>}>
    <p className="ui-dialog-description">写完会留下会议记录，再结束会议。你不用写总结。</p>
    <fieldset className="meeting-member-options" disabled={busy || !!room.closing || !meeting.connected}><legend>本会成员</legend>{room.members.map(id => <label key={id}><input type="radio" name="meeting-scribe" value={id} checked={scribe === id} onChange={() => setScribe(id)} /><span>{meetingMemberName(id, roster)}</span></label>)}</fieldset>
    {room.closing && <LoadingState>{meetingMemberName(room.closing.scribe, roster)}在写纪要…说一句话就取消结束</LoadingState>}
    {!room.members.length && <EmptyState>没有成员了，先加一只。</EmptyState>}
    {meeting.actionError && <ErrorState>{meeting.actionError}</ErrorState>}
  </Dialog>;
}
