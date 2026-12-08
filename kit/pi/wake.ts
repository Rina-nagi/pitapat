import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import collect from '../core/wake/collect.js';
import once from '../core/wake/once.js';
import orderWakeContext from '../core/wake/order.js';
import render from '../core/wake/render.js';

export default function wake(pi: ExtensionAPI) {
  pi.registerFlag('mousecrew-wake-items', {
    description: 'JSON array of wake items',
    type: 'string',
  });
  pi.registerFlag('mousecrew-wake-state-dir', {
    description: 'Directory for per-session wake markers',
    type: 'string',
  });

  pi.on('before_agent_start', (_event, ctx) => {
    const itemsJson = pi.getFlag('mousecrew-wake-items');
    const stateDirectory = pi.getFlag('mousecrew-wake-state-dir');
    if (typeof itemsJson !== 'string') throw new Error('--mousecrew-wake-items is required');
    if (typeof stateDirectory !== 'string') throw new Error('--mousecrew-wake-state-dir is required');

    const state = once(ctx.sessionManager.getSessionId(), stateDirectory);
    if (state.injected) return;

    const content = render(collect(JSON.parse(itemsJson)));
    state.mark();
    return {
      message: {
        customType: 'wake-context',
        content,
        display: false,
      },
    };
  });

  pi.on('context', (event) => {
    const messages = orderWakeContext(event.messages);
    if (messages !== event.messages) return { messages };
  });
}
