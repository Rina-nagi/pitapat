import { createContext } from 'react';
import { providerRunner } from '../../../kit/launch-options.mjs';
import { sideWindowFor } from './sideWindows.js';

export const CarryByRelay = createContext(false);

export const carriesByRelay = (workspace, window, side) => workspace?.conversationRelay?.enabled === true
  && window?.transport === 'local' && side?.side == null;

export function canChooseCarry(current, next) {
  if (!current || !next.provider || !['claude', 'pi'].includes(current.runner) || !['claude', 'pi'].includes(next.runner)) return false;
  return current.runner !== next.runner || next.runner === 'claude' && (next.account === 'new' || (next.account || '') !== (current.claudeAccount || ''));
}

export const loginCarriesByRelay = state => carriesByRelay(state.workspaces.find(item => item.id === state.workspaceId),
  state.windows[state.windowId], sideWindowFor(state.sides, state.windowId));

export default function canChooseLoginCarry(state) {
  if (loginCarriesByRelay(state)) return false;
  return canChooseCarry(state.windows[state.windowId], { runner: providerRunner(state.provider), provider: state.provider, account: state.claudeAccountId });
}
