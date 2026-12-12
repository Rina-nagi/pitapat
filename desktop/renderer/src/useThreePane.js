import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import useOverlayDismiss, { restoreOverlayFocus } from './useOverlayDismiss.js';
import { sidePanelWidth, subscribeSidePanel } from './SidePanel.jsx';
import { NARROW_WINDOW, collapseBelow, navState, nextNav, threePaneStyle } from './threePaneLayout.js';

const docked = current => current.floating ? { ...current, floating: false } : current;

const windowQuery = limit => window.matchMedia(`(width < ${limit}px)`);
const notBelow = () => false;

function useWindowBelow(limit) {
  const subscribe = useCallback(changed => {
    if (!limit) return () => {};
    const media = windowQuery(limit);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, [limit]);
  return useSyncExternalStore(subscribe, () => Boolean(limit) && windowQuery(limit).matches, notBelow);
}

const useBrowserWidth = () => useSyncExternalStore(subscribeSidePanel, sidePanelWidth, sidePanelWidth);

export function usePickedView(initial) {
  const [shown, setShown] = useState({ view: initial, picks: 0 });
  const pick = useCallback(view => setShown(current => ({ view, picks: current.picks + 1 })), []);
  return [shown.view, pick, shown.picks];
}

export default function useThreePane({ panelOpen, inspectorOpen, picks }) {
  const [nav, setNav] = useState({ manual: false, floating: false });
  const right = panelOpen ? 'browser' : inspectorOpen ? 'inspector' : 'none';
  const browserWidth = useBrowserWidth(), limit = collapseBelow({ right, browserWidth });
  const tight = useWindowBelow(limit), narrow = useWindowBelow(NARROW_WINDOW + 1);
  const surface = useRef(null), trigger = useRef(null), room = useRef(null);
  const state = navState({ manual: nav.manual, tight });
  const floating = nav.floating && state === 'auto';
  useEffect(() => {
    if (floating && surface.current?.contains(document.activeElement)) restoreOverlayFocus(trigger.current);
    setNav(docked);
  }, [picks, right, tight]);
  useOverlayDismiss({ open: floating, surface, trigger, onClose: () => setNav(docked) });
  const toggle = () => setNav(nextNav({ state, manual: nav.manual, floating, unmanualState: navState({ manual: false, tight }) }));
  const reveal = () => setNav({ manual: false, floating: false });
  return { collapsed: state !== 'shown', floating, narrow, style: { ...threePaneStyle, '--side-panel-width': `${browserWidth}px` }, surface, trigger, room, toggle, reveal };
}
