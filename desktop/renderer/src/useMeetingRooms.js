import { useEffect, useRef, useState } from 'react';
import { createMeetingRoomState } from './meetingRoomState.js';
import { meetingRoster } from './meetingRoomView.js';
import { useKnownSides } from './sideDirectory.js';

export default function useMeetingRooms(client, selected, ready, updates, active) {
  const owner = useRef(null), revisions = useRef(null);
  const [view, setView] = useState(null);
  useEffect(() => {
    const store = createMeetingRoomState(client, state => setView({ client, state }));
    owner.current = store; revisions.current = updates;
    store.setActive(active); store.select(selected); store.setReady(ready);
    const unsubscribe = client.subscribe(() => store.invalidate());
    return () => { unsubscribe(); store.close(); owner.current = null; };
  }, [client]);
  useEffect(() => { owner.current?.setActive(active); }, [active]);
  useEffect(() => { owner.current?.select(selected); }, [selected]);
  useEffect(() => {
    const previous = revisions.current;
    const wasConnected = owner.current?.snapshot().connected;
    owner.current?.setReady(ready);
    if (ready && wasConnected && previous && previous.connection !== updates.connection) owner.current?.refresh();
    const ids = Object.keys(updates.ids).filter(id => updates.ids[id] !== previous?.ids[id]);
    owner.current?.notify(ids);
    revisions.current = updates;
  }, [ready, updates]);
  const current = view?.client === client ? view.state : { meetings: [], messages: [], room: null, connected: false, draft: '', selected: null };
  const state = current.selected === selected ? current : { ...current, selected: null, room: null, messages: [], paging: null, draft: '', pending: '', actionError: '' };
  return { ...state, room: state.room === undefined ? state.meetings.find(room => room.id === state.selected) : state.room,
    setDraft: value => owner.current?.setDraft(value), send: () => owner.current?.send(), rename: (id, topic) => owner.current.rename(id, topic),
    refresh: () => owner.current?.refresh(), readList: () => owner.current?.readList(), readHistory: () => owner.current?.readHistory(),
    readMoreMeetings: () => owner.current?.readMoreMeetings(), readOlder: () => owner.current?.readOlder(), reportKeep: ids => owner.current?.reportKeep(ids),
    pause: () => owner.current?.pause(), finish: scribe => owner.current?.finish(scribe),
    addMember: id => owner.current?.addMember(id), removeMember: id => owner.current?.removeMember(id),
    clearError: () => owner.current?.clearError(), enterCreated: (room, opening) => owner.current?.enterCreated(room, opening),
  };
}

export function useMeetingRoster(crew, meetings) {
  const rooms = meetings.room ? [...meetings.meetings, meetings.room] : meetings.meetings;
  useKnownSides(crew.sideDirectory, [...new Set(rooms.flatMap(room => room.members || []))].sort());
  return meetingRoster(crew.agents, crew.sideWindows);
}
