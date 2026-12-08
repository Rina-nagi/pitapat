import { BROWSER_GAP, CENTER_MIN_WIDTH, PANEL_MARGIN, PANEL_MIN_WIDTH } from './sidePanelLayout.js';

export const NAV_WIDTH = 268;
export const INSPECTOR_WIDTH = 360;
export const NARROW_WINDOW = 1100;

export const threePaneStyle = {
  '--nav-size': `${NAV_WIDTH}px`,
  '--center-min-width': `${CENTER_MIN_WIDTH}px`,
  '--panel-min-width': `${PANEL_MIN_WIDTH}px`,
  '--inspector-width': `${INSPECTOR_WIDTH}px`,
  '--browser-gap': `${BROWSER_GAP}px`,
  '--panel-margin': `${PANEL_MARGIN}px`,
};

export function rightPaneWidth({ right, browserWidth }) {
  if (right === 'browser') return browserWidth + BROWSER_GAP;
  return right === 'inspector' ? INSPECTOR_WIDTH : 0;
}

export function collapseBelow({ right, browserWidth }) {
  const need = rightPaneWidth({ right, browserWidth });
  return need ? NAV_WIDTH + need + CENTER_MIN_WIDTH : 0;
}

export function navState({ manual, tight }) {
  if (manual) return 'manual';
  return tight ? 'auto' : 'shown';
}

export function nextNav({ state, manual, floating, unmanualState }) {
  if (state === 'shown') return { manual: true, floating: false };
  if (state === 'manual') return { manual: false, floating: unmanualState === 'auto' };
  return { manual, floating: !floating };
}
