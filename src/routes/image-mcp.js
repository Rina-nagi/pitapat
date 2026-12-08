const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { authenticatedAgent } = require('../lib/require-token');

const TOOL = {
  name: 'generate_image',
  description: 'Generate one PNG with the signed-in ChatGPT / Codex subscription and save it in the window workspace.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', minLength: 1, maxLength: 12000 },
      size: {
        type: 'string', enum: ['auto', '1024x1024', '1536x1024', '1024x1536'],
        default: '1024x1024',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
};

function serverFor(images, agent) {
  const server = new Server(
    { name: 'mousecrew-image', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [TOOL] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== TOOL.name) {
      return toolError({
        publicMessage: 'Unknown image tool.', publicCode: 'UNKNOWN_TOOL', publicStatus: null,
      });
    }
    try {
      const result = await images.generate(agent, request.params.arguments || {});
      const output = {
        path: result.path,
        revised_prompt: result.revised_prompt,
        size: result.size,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(output) }],
      };
    } catch (error) {
      return toolError(error);
    }
  });
  return server;
}

function toolError(error) {
  const output = {
    error: error.publicMessage || 'Image generation failed.',
    code: error.publicCode || 'IMAGE_GENERATION_FAILED',
    ...(Number.isInteger(error.publicStatus) ? { status: error.publicStatus } : {}),
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(output) }],
    isError: true,
  };
}

function createImageMcpRouter({ images, requireToken }) {
  const router = express.Router();
  router.use('/mcp/image', requireToken);
  router.post('/mcp/image', async (req, res) => {
    const server = serverFor(images, authenticatedAgent(req));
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
    router[method]('/mcp/image', (_req, res) => res.status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    }));
  }
  return router;
}

module.exports = { createImageMcpRouter };
