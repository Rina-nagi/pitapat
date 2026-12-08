import React from 'react';
import Button from './Button.jsx';
import MeetingList from './MeetingList.jsx';

export default function MeetingLobby({ meeting, onSelect, onCreate }) {
  return <section className="meeting-lobby" aria-label="全部会议室">
    <header className="meeting-room-heading"><div><h2>全部会议室</h2><p className="meeting-note">进行中与暂停的会议直接列出，已结束的留在下面。</p></div><Button disabled={!meeting.connected} onClick={onCreate}>开一个会</Button></header>
    <MeetingList meeting={meeting} selected={null} onSelect={onSelect} />
    <p className="meeting-note">看记录不会重开，发一句才接着聊。</p>
  </section>;
}
