export const unreachableLanes = (state, devices) => state.lanes.filter(lane => lane.status === 'ok' && lane.more && (state.only == null || lane.deviceId === state.only)
  && devices.find(device => device.id === lane.deviceId)?.state !== 'ready');

// 切后台时手机把每台都标成掉线：这时翻页只会把那台记成后面没加载出来、要人点重试，所以等它连回来再翻。
export function pausedWhileUnreachable(reader, devices) {
  return { ...reader, more: () => unreachableLanes(reader.snapshot(), devices()).length ? undefined : reader.more() };
}
