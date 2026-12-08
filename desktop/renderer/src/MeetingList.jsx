import React, { useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import GroupCard from './GroupCard.jsx';
import PageEnd from './PageEnd.jsx';
import { meetingStatus } from './meetingRoomView.js';

export default function MeetingList({ meeting, selected, onSelect, onCreate, onViewAll, onContextMenu }) {
  const [expanded, setExpanded] = useState(false);
  const current = meeting.meetings.filter(room => room.status !== 'ended' || room.closing);
  const ended = meeting.meetings.filter(room => room.status === 'ended' && !room.closing);
  const endedTotal = meeting.endedTotal ?? ended.length;
  const row = room => <Button variant="row" key={room.id} className={`meeting-list-row${selected === room.id ? ' selected' : ''}`} aria-pressed={selected === room.id} aria-current={selected === room.id ? 'page' : undefined} onContextMenu={onContextMenu ? event => onContextMenu(event, room) : undefined} onClick={() => onSelect(room.id)}><strong>{room.topic}</strong><small>{meetingStatus(room)} · {room.members.length}只鼠</small></Button>;
  return <section className="meeting-list" aria-label="会议室"><header><h3>会议室</h3>{onCreate && <Button size="compact" variant="ghost" aria-label="新建会议" disabled={!meeting.connected} onClick={onCreate}>＋</Button>}</header>
    {!meeting.connected && !meeting.listLoaded ? <ErrorState>连不上 · 还没读到会议</ErrorState> : meeting.listError ? <ErrorState>会议列表没读到{meeting.listLoaded ? ' · 上次读到' : ''} <Button size="compact" disabled={!meeting.connected || meeting.listReading} onClick={meeting.readList}>重试</Button></ErrorState> : !meeting.listLoaded && meeting.listReading ? <LoadingState>正在读会议…</LoadingState> : meeting.listLoaded && !meeting.meetings.length ? <EmptyState>还没有会议</EmptyState> : null}
    {!meeting.connected && meeting.listLoaded && <ErrorState>连不上 · 显示上次读到的会议</ErrorState>}
    {current.length > 0 && <GroupCard>{current.map(row)}</GroupCard>}
    {endedTotal > 0 && <details className="meeting-ended-list" onToggle={event => setExpanded(event.currentTarget.open)}><summary>已结束 · {endedTotal}</summary>{ended.length > 0 && <GroupCard>{ended.map(row)}</GroupCard>}{expanded && <PageEnd enabled={meeting.connected && !meeting.listReading} nextCursor={meeting.listNextCursor} loading={meeting.listReading || meeting.listMoreReading} error={meeting.listMoreError} errorText="会议列表没读到" onMore={meeting.readMoreMeetings} endText="" />}</details>}
    {onViewAll && <Button variant="ghost" onClick={onViewAll}>查看全部会议室 →</Button>}
  </section>;
}
