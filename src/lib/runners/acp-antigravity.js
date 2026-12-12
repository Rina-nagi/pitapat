'use strict';

const { buildAcpSystemPrompt } = require('./system-prompt');

module.exports = Object.freeze({
  prepare: () => ({ args: [], tailArgs: [] }),
  effortOptions(result) {
    const thought = result?.configOptions?.find(option => option.category === 'thought_level');
    return thought ? { id: thought.id, levels: (thought.options || []).map(option => option.value) } : null;
  },
  effortRequest(value, sessionId, options) {
    return { method: 'session/set_config_option', params: { sessionId, configId: options.id, value } };
  },
  readEffort: result => result?.configOptions?.find(option => option.category === 'thought_level')?.currentValue,
  sessionParams(cfg) {
    return { _meta: { antigravity: { systemPrompt: { append: buildAcpSystemPrompt(cfg) } } } };
  },
  modelRequest(cfg, sessionId) {
    return cfg.acp.model ? { method: 'session/set_model', params: { sessionId, modelId: cfg.acp.model } } : null;
  },
  translate(event) {
    if (event.method !== 'session/update') return null;
    const update = event.params?.update;
    if (update?.sessionUpdate === 'usage_update') {
      if (!Number.isFinite(update.used) || update.used < 0 || !Number.isFinite(update.size) || update.size <= 0) return [];
      return [{ type: 'context', tokens: update.used, window: update.size, final: true }];
    }
    return ['available_commands_update', 'session_info_update', 'config_option_update'].includes(update?.sessionUpdate) ? [] : null;
  },
  permission({ toolCall }, servers) {
    const name = toolCall.name;
    const server = typeof name === 'string' && servers.filter(item => name.startsWith(`mcp_${item.name}_`))
      .sort((left, right) => right.name.length - left.name.length)[0];
    return server ? { identity: { serverName: server.name, toolName: name.slice(`mcp_${server.name}_`.length) },
      tool: name.slice(`mcp_${server.name}_`.length) } : { tool: name };
  },
  toolName: update => update.name,
  silent: [],
  quotaProfile: () => ({ identity: null, billing: 'unknown', reportsQuota: false }),
  sessionCopy: require('./acp-antigravity-session-copy'),
});
