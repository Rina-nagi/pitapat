import { useEffect, useRef, useState } from 'react';

export const placeOf = ({ deviceId, selected, groupView }) => selected ? `${deviceId}|window:${selected}`
  : groupView === 'crew' ? 'home|group' : groupView?.startsWith('meeting:') ? `home|${groupView}` : null;

// 打开哪扇、跳到哪条住在层外：转场垫底那份不拿 jump，离开那个地方就清掉。
export default function useMobileJump({ here, crewOf, enterWindow, enterGroup }) {
  const [jump, setJump] = useState(null);
  const serial = useRef(0);
  const matches = !!jump && jump.place === here;
  useEffect(() => { if (jump && !matches) setJump(null); }, [jump, matches]);
  const start = patch => { serial.current += 1; setJump({ serial: serial.current, fromSearch: true, archived: false, ...patch }); };
  const openHit = hit => {
    if ((hit.kind === 'group' || hit.kind === 'meeting') && hit.deviceId !== 'home') return 'remote-group';
    if (hit.kind === 'group') { enterGroup('crew'); start({ place: 'home|group', kind: 'group', hit }); return null; }
    if (hit.kind === 'meeting') { enterGroup(`meeting:${hit.meetingId}`); start({ place: `home|meeting:${hit.meetingId}`, kind: 'meeting', hit }); return null; }
    const crew = crewOf(hit.deviceId);
    enterWindow(hit.windowId, hit.deviceId);
    start({ place: `${hit.deviceId}|window:${hit.windowId}`, kind: 'window', hit, archived: !!crew?.agentsReady && !crew.agents[hit.windowId] });
    return null;
  };
  return {
    jump: matches ? jump : null,
    openHit,
    openWindow(windowId, deviceId) { enterWindow(windowId, deviceId); start({ place: `${deviceId}|window:${windowId}`, kind: 'window', hit: null }); },
    jumpTo(hit) { start({ place: here, kind: 'window', hit, archived: matches && jump.archived, fromSearch: matches && jump.fromSearch }); },
    leave: () => setJump(current => current && { ...current, hit: null }),
  };
}
