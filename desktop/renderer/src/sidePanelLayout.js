export const PANEL_MIN_WIDTH = 360;
export const PANEL_MIN_HEIGHT = 280;
export const CENTER_MIN_WIDTH = 560;
export const BROWSER_DEFAULT_WIDTH = 480;
export const PANEL_MARGIN = 12;
export const BROWSER_GAP = 20;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function panelArea(workspace, inputTop, narrow) {
  const left = workspace.left + 12, top = workspace.top + 12;
  const right = Math.max(left + 1, workspace.right - 12);
  const bottom = Math.max(top + 1, Math.min(workspace.bottom - 14, narrow ? inputTop - 12 : Infinity));
  return { left, top, right, bottom };
}

export function clampPanelRect(rect, area) {
  const maxWidth = area.right - area.left, maxHeight = area.bottom - area.top;
  const width = clamp(rect.width, Math.min(PANEL_MIN_WIDTH, maxWidth), maxWidth);
  const height = clamp(rect.height, Math.min(PANEL_MIN_HEIGHT, maxHeight), maxHeight);
  return { x: clamp(rect.x, area.left, area.right - width), y: clamp(rect.y, area.top, area.bottom - height), width, height };
}

export function dockedPanelRect(area, width) {
  return clampPanelRect({ x: area.right - width, y: area.top, width, height: area.bottom - area.top }, area);
}

export function movePanelRect(rect, dx, dy, area) {
  return clampPanelRect({ ...rect, x: rect.x + dx, y: rect.y + dy }, area);
}

export function resizePanelRect(rect, edge, dx, dy, area) {
  const minWidth = Math.min(PANEL_MIN_WIDTH, area.right - area.left), minHeight = Math.min(PANEL_MIN_HEIGHT, area.bottom - area.top);
  let left = rect.x, top = rect.y, right = rect.x + rect.width, bottom = rect.y + rect.height;
  if (edge.includes('w')) left = clamp(left + dx, area.left, right - minWidth);
  if (edge.includes('e')) right = clamp(right + dx, left + minWidth, area.right);
  if (edge.includes('n')) top = clamp(top + dy, area.top, bottom - minHeight);
  if (edge.includes('s')) bottom = clamp(bottom + dy, top + minHeight, area.bottom);
  return clampPanelRect({ x: left, y: top, width: right - left, height: bottom - top }, area);
}

export function browserWidthMax(roomWidth) {
  return Math.max(PANEL_MIN_WIDTH, roomWidth - BROWSER_GAP - CENTER_MIN_WIDTH);
}

export function clampBrowserWidth(value, roomWidth) {
  const width = Number(value);
  if (Number.isNaN(width)) return BROWSER_DEFAULT_WIDTH;
  return Math.round(Math.max(PANEL_MIN_WIDTH, Math.min(browserWidthMax(roomWidth), width)));
}

export function draggedBrowserWidth(start, clientX) {
  return start.width + start.clientX - clientX;
}

export function dividerKeyWidth(key, width) {
  if (key === 'Home') return PANEL_MIN_WIDTH;
  if (key === 'End') return Infinity;
  return width + (key === 'ArrowLeft' ? 16 : -16);
}

export function dividerAria(width, roomWidth) {
  const measured = Number.isFinite(roomWidth);
  return {
    'aria-valuemin': PANEL_MIN_WIDTH,
    'aria-valuemax': measured ? browserWidthMax(roomWidth) : undefined,
    'aria-valuenow': measured ? clampBrowserWidth(width, roomWidth) : Math.round(width),
  };
}
