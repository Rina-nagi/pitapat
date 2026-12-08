const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { authenticatedAgent } = require('../lib/require-token');

const TOOLS = [
  {
    name: 'navigate',
    description: 'Open an absolute HTTP(S) URL in the app browser.',
    inputSchema: {
      type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false,
    },
  },
  {
    name: 'back',
    description: 'Go back once in the app browser history.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'snapshot',
    description: 'Read the page accessibility snapshot and interactive element refs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'click',
    description: 'Click an element from the latest snapshot by ref.',
    inputSchema: {
      type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'], additionalProperties: false,
    },
  },
  {
    name: 'fill',
    description: 'Replace the value of an element from the latest snapshot.',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string' }, value: { type: 'string' } },
      required: ['ref', 'value'], additionalProperties: false,
    },
  },
  {
    name: 'type',
    description: 'Append text to an element from the latest snapshot.',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string' }, value: { type: 'string' } },
      required: ['ref', 'value'], additionalProperties: false,
    },
  },
  {
    name: 'press',
    description: 'Press a key in the app browser.',
    inputSchema: {
      type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false,
    },
  },
  {
    name: 'screenshot',
    description: 'Capture the app browser viewport as PNG.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'state',
    description: 'Read the app browser URL, title, visibility, bounds, and back availability.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

function snapshotText(result) {
  const state = [
    `visible: ${result.visible}`,
    `url: ${result.url}`,
    `title: ${result.title}`,
    `canGoBack: ${result.canGoBack}`,
    `bounds: ${JSON.stringify(result.bounds)}`,
  ];
  return `${state.join('\n')}\n\n${result.text || ''}`;
}

function toolResult(name, result) {
  if (name === 'screenshot') {
    return { content: [{ type: 'image', mimeType: result.mimeType, data: result.data }] };
  }
  if (name === 'snapshot') {
    return { content: [{ type: 'text', text: snapshotText(result) }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

function serverFor(browser, agent) {
  const server = new Server(
    { name: 'mousecrew-browser', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await browser.call(agent, request.params.name, request.params.arguments || {});
    return toolResult(request.params.name, result);
  });
  return server;
}

function createBrowserMcpRouter({ browser, requireToken }) {
  const router = express.Router();
  router.use('/mcp/browser', requireToken);
  router.post('/mcp/browser', async (req, res) => {
    const server = serverFor(browser, authenticatedAgent(req));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0', error: { code: -32603, message: error.message }, id: null,
        });
      }
    }
  });
  for (const method of ['get', 'delete']) {
    router[method]('/mcp/browser', (_req, res) => res.status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    }));
  }
  return router;
}

module.exports = { createBrowserMcpRouter };
