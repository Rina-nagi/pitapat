'use strict';

const CALLS = Symbol.for('mousecrew.test.piGatewayCalls');

module.exports = function piMcpGatewayFixture(pi) {
  pi.registerFlag('mousecrew-test-gateway-servers', {
    description: 'JSON list of servers the fixture gateway reports as live',
    type: 'string',
  });
  pi.on('turn_start', () => {
    const servers = JSON.parse(pi.getFlag('mousecrew-test-gateway-servers') || '[]');
    pi.events.emit('pi-mcp-adapter/status/v1', { version: 1, servers: servers.map(name => ({ name })) });
  });
  pi.registerTool({
    name: 'mcp',
    label: 'MCP',
    description: 'Fixture gateway that only records the parameters it is asked to run with.',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string' },
        server: { type: 'string' },
        args: { type: 'object' },
      },
      additionalProperties: false,
    },
    async execute(_id, params) {
      (globalThis[CALLS] ||= []).push(structuredClone(params));
      return { content: [{ type: 'text', text: 'fixture gateway ran' }], details: {} };
    },
  });
};
