import { crew, kind } from './device-frame-fixture.mjs';
export { kind, mobile, noop, bridge, devices, deviceSource, createDeviceClient, useHomeGroup, createWebDeviceSource } from './device-frame-fixture.mjs';
export { crew };
if (kind === 'collected') {
  crew.sideWindows.find(side => side.id === 'sleep').side.collected = true;
  crew.agents.sleep.side = { ...crew.agents.sleep.side, collected: true };
  crew.resumeSideWindow = async () => { throw Error('合成失败：暂时叫不回来'); };
}
crew.sessions.primary = { currentLocalSessionId: 'local-1', sessions: Array.from({ length: 5 }, (_, i) => ({ localSessionId: 'local-' + i, sessionId: 'session-' + i, runner: 'pi', title: `第 ${i + 1} 次讨论 · ${i === 1 ? '正在使用的会话' : '历史会话'}`, lastActiveAt: '2026-11-01T10:00:00Z' })) };
export default function useCrew(client, selected) { return { ...crew, approvalStream: selected }; }
