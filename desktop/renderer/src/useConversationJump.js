import { useEffect, useRef, useState } from 'react';

const placeOf = (view, windowId, meetingId) => view === 'conversation' ? `window:${windowId}` : view === 'meeting' ? `meeting:${meetingId}` : view;

export default function useConversationJump({ navigation, crew, deviceId, view, selected, meetingId, homeOnly, setView, setSelection, setTab, chooseMeeting, onActivateDevice }) {
  const [jump, setJump] = useState(null);
  const handled = useRef(null);
  useEffect(() => {
    const section = typeof navigation?.section === 'object' ? navigation.section : null;
    if (section?.name !== 'conversation' || handled.current === navigation.serial) return;
    if (!crew.agentsReady && (section.kind || 'window') === 'window' && !section.hit) return;
    handled.current = navigation.serial;
    const { kind = 'window', windowId, hit = null } = section;
    if (kind === 'meeting') {
      chooseMeeting(section.meetingId);
      setJump({ serial: navigation.serial, place: placeOf('meeting', null, section.meetingId), kind, hit });
      return;
    }
    if (kind === 'group') {
      onActivateDevice?.(deviceId); setTab('group'); setView('group');
      setJump({ serial: navigation.serial, place: 'group', kind, hit });
      return;
    }
    const known = crew.agentsReady && typeof windowId === 'string' && Object.hasOwn(crew.agents, windowId);
    if (!known && !hit) { setView('dashboard'); return; }
    setView('conversation'); setSelection({ deviceId, windowId });
    setJump({ serial: navigation.serial, place: placeOf('conversation', windowId), kind, hit, archived: !known, fromSearch: !!section.fromSearch || !!hit });
  }, [navigation, crew.agentsReady]);
  const here = placeOf(view, selected, meetingId);
  const matches = !!jump && (jump.place === here || (homeOnly && jump.place === 'group' && here === 'home-group'));
  useEffect(() => { if (jump && !matches) setJump(null); }, [jump, matches]);
  return { jump: matches ? jump : null, leave: () => setJump(current => current && { ...current, hit: null }) };
}
