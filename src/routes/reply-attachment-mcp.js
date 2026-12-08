const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/ajv-provider.js');
const DmAttachments = require('../lib/dm-attachments');
const { REPLY_ATTACHMENT_TOOL_NAMES } = require('../lib/McpConfig');
const { authenticatedAgent } = require('../lib/require-token');

const [TOOL_NAME] = REPLY_ATTACHMENT_TOOL_NAMES;
const TOOL = {
  name: TOOL_NAME,
  description: 'Attach one or more files from this workspace to the current direct reply. Images are displayed and sent as photos; other files are displayed as file cards and sent as documents. Paths may be relative to the workspace or absolute.',
  inputSchema: {
    type: 'object',
    properties: {
      paths: {
        type: 'array', minItems: 1, maxItems: DmAttachments.LIMITS.count,
        items: { type: 'string', minLength: 1 },
      },
    },
    required: ['paths'],
    additionalProperties: false,
  },
};
const validator = new AjvJsonSchemaValidator().getValidator(TOOL.inputSchema);

function result(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function serverFor(manager, agent) {
  const server = new Server(
    { name: 'mousecrew-reply-attachment', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [TOOL] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== TOOL.name) {
      return result(`Unknown reply attachment tool: ${request.params.name}`, true);
    }
    const validation = validator(request.params.arguments ?? {});
    if (!validation.valid) {
      return result(`Invalid arguments for ${TOOL_NAME}: ${validation.errorMessage}`, true);
    }
    const runtime = manager.runtime(agent);
    if (!runtime) return result(`Unknown local agent: ${agent}`, true);
    try {
      const attachments = runtime.attachReplyFiles(validation.data.paths);
      const output = { attachments };
      return result(JSON.stringify(output));
    } catch (error) {
      return result(error.message, true);
    }
  });
  return server;
}

function createReplyAttachmentMcpRouter({ manager, requireToken }) {
  const router = express.Router();
  router.use('/mcp/reply-attachment', requireToken);
  router.post('/mcp/reply-attachment', async (req, res) => {
    const agent = authenticatedAgent(req);
    if (!agent || !agent.trim()) {
      return res.status(400).json({
        jsonrpc: '2.0', error: { code: -32602, message: 'X-Mousecrew-Agent header is required.' }, id: null,
      });
    }
    const server = serverFor(manager, agent.trim());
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
    return undefined;
  });
  for (const method of ['get', 'delete']) {
    router[method]('/mcp/reply-attachment', (_req, res) => res.status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    }));
  }
  return router;
}

module.exports = { createReplyAttachmentMcpRouter };
