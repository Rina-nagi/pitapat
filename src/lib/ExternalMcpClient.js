'use strict';

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const ExternalMcpToolTransport = require('./ExternalMcpToolTransport');

class ExternalMcpClient extends Client {
  constructor() {
    super({ name: 'mousecrew-external-mcp', version: '1.0.0' }, { capabilities: {} });
  }

  connect(transport, options) {
    this.toolTransport = new ExternalMcpToolTransport(transport);
    return super.connect(this.toolTransport, options);
  }

  request(request, resultSchema, options) {
    // SDK request always installs a deadline; its public Transport is the no-deadline boundary.
    if (request.method === 'tools/call') return this.toolTransport.request(request, resultSchema, options);
    return super.request(request, resultSchema, options);
  }
}

module.exports = ExternalMcpClient;
