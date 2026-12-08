export function meetingRoster(agents, sideWindows) {
  const roster = { ...agents };
  for (const side of sideWindows || []) roster[side.id] = { ...roster[side.id], ...side, displayName: side.displayName || roster[side.id]?.displayName || side.id.slice(0, 8) };
  return roster;
}

export const meetingMemberName = (id, roster) => roster[id]?.displayName || id?.slice(0, 8) || '—';
export const meetingStatus = room => room.closing ? '在写纪要' : ({ open: '进行中', paused: '已暂停', ended: '已结束' }[room.status] || '状态未知');

export function meetingRoomView(room, roster, connected, mobile) {
  if (!connected) return { status: '连不上', detail: '消息停在上次读到的地方，连回来会自己补上。', placeholder: '连回来以后才能发', canPause: false, canClose: false };
  const members = room.members;
  const status = meetingStatus(room);
  if (room.closing) return { status, detail: `${meetingMemberName(room.closing.scribe, roster)}在写纪要…说一句话就取消结束`, placeholder: '说一句话就取消结束', canPause: false, canClose: false };
  if (room.status === 'ended') return { status, detail: '看记录不会重开，发一句才接着聊。', placeholder: '发一句接着聊', canPause: false, canClose: false };
  if (!members.length) return { status, detail: '没有成员了，先加一只', placeholder: mobile ? '先在电脑上加一只鼠' : '先加一只鼠', canPause: false, canClose: false };
  if (room.status === 'paused') return { status, detail: '说一句就接着', placeholder: '说一句就接着', canPause: false, canClose: true };
  const index = members.indexOf(room.nextSpeaker);
  const next = index >= 0 && members.length > 1 ? members[(index + 1) % members.length] : null;
  return { status, detail: room.nextSpeaker ? `轮到 ${meetingMemberName(room.nextSpeaker, roster)}${next ? `，接着是 ${meetingMemberName(next, roster)}` : ''}` : '等这一轮开始', placeholder: `给${room.topic}说句话…`, canPause: true, canClose: true };
}
