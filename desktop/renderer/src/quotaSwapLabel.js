import { brainLabel } from './brainLabel.js';
import { localResetTime } from './localResetTime.js';

export function quotaSwapLabel(swap) {
  return swap ? `额度换用 · 原来是 ${brainLabel(swap.from)} · 约 ${localResetTime(swap.resetsAt)} 换回` : '';
}
