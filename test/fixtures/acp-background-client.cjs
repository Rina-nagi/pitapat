'use strict';

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

class AcpBackgroundClient {
  constructor(servers, approve) {
    this.server = servers.find(server => server.name === 'mousecrew_background');
    this.approve = approve;
  }

  async call(spec) {
    if (!this.server) throw new Error('App background MCP server was not supplied to the ACP process');
    if (spec.name && !await this.approve(spec.name, spec.arguments || {})) {
      return { isError: true, content: [{ type: 'text', text: 'fixture permission denied' }] };
    }
    const client = new Client({ name: 'actual-fake-acp-process', version: '1.0.0' });
    const headers = Object.fromEntries(this.server.headers.map(header => [header.name, header.value]));
    const transport = new StreamableHTTPClientTransport(new URL(this.server.url), { requestInit: { headers } });
    try {
      await client.connect(transport);
      return spec.name ? await client.callTool({ name: spec.name, arguments: spec.arguments || {} }) : await client.listTools();
    } finally {
      await client.close();
    }
  }
}

module.exports = AcpBackgroundClient;
