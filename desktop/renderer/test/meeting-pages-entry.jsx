import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MeetingRoom from '../src/MeetingRoom.jsx';
import MeetingLobby from '../src/MeetingLobby.jsx';
import MeetingList from '../src/MeetingList.jsx';
import MobileGroups, { MobileMeetingRoom } from '../mobile/MobileGroups.jsx';
import useMeetingRooms from '../src/useMeetingRooms.js';

const scene = new URLSearchParams(location.search).get('scene');
const calls = [];
const client = {
  deviceId: 'meeting-pages-fixture', revision: () => 0, key: (...parts) => parts.join(':'), subscribe: () => () => {},
  async api(route, options = {}) {
    calls.push(route);
    const response = await fetch(route, { ...options, headers: { Authorization: 'Bearer test-token-abcdefghijklmnop', 'Content-Type': 'application/json' }, body: options.body ? JSON.stringify(options.body) : undefined });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status, code: data.code });
    return data;
  },
};
const updates = { connection: 1, ids: {} };
const roster = { backend: { displayName: '示例鼠', state: 'idle' } };

function Fixture() {
  const [selected, select] = useState(scene.endsWith('room') ? scene.includes('folded') ? 'room-c' : 'room-a' : null);
  const meeting = useMeetingRooms(client, selected, true, updates, true);
  window.fixture = { meeting, calls, select };
  const props = { meeting, client, roster, avatars: {}, profile: { name: '示例用户' }, onOpenFile() {} };
  let content;
  if (scene.startsWith('mobile') && scene.endsWith('room')) content = <MobileMeetingRoom {...props} />;
  else if (scene.endsWith('room')) content = <MeetingRoom {...props} />;
  else if (scene === 'mobile-list') content = <MobileGroups name="工单群" connected homeGroup={{ enabled: false }} meetings={meeting} onSelect={value => select(value.slice('meeting:'.length))} />;
  else if (scene === 'desktop-sidebar') content = <aside style={{ overflow: 'auto', flex: 1 }}><MeetingList meeting={meeting} onSelect={select} /></aside>;
  else content = <MeetingLobby meeting={meeting} onSelect={select} onCreate={() => {}} />;
  return scene.startsWith('mobile') ? <main className="mobile-shell"><header className="mobile-header"><div className="mobile-heading"><strong>{scene.endsWith('room') ? '会议室' : '群'}</strong></div></header>{content}</main> : <main style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>{content}</main>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
