const pgrepFlBlockReason = require('../core/pgrep-fl/pgrepFlBlockReason');

const COMMAND_TOOLS = new Set(['bash', 'background_run']);

module.exports = function pgrepFlGuard(pi) {
  pi.on('tool_call', async (event) => {
    if (!COMMAND_TOOLS.has(event.toolName)) return undefined;
    const input = event.input && typeof event.input === 'object' ? event.input : {};
    if (typeof input.command !== 'string') return undefined;
    const reason = pgrepFlBlockReason(input.command);
    if (reason === null) return undefined;
    return { block: true, reason };
  });
};
