import { turnRunning } from './windowStatus.js';

export function backendInterruptionEntries(agents) {
  return Object.entries(agents).filter(([, agent]) => agent.transport === 'local' && turnRunning(agent.state));
}
