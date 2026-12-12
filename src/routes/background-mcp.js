const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/ajv-provider.js');
const { capabilitiesFor } = require('../lib/runner-capabilities');
const BackgroundTools = require('../../kit/core/background/BackgroundTools');

const PATH = '/mcp/background';
const tools = BackgroundTools.definitions.map(({ name, description, parameters }) => ({
  name, description, inputSchema: parameters,
}));
const schema = new AjvJsonSchemaValidator();
const validators = new Map(tools.map(tool => [tool.name, schema.getValidator(tool.inputSchema)]));

function owner(manager, req) {
  const auth = req.mousecrewAuth;
  if (auth?.kind !== 'scoped' || auth.scope !== 'agent-process') return null;
  const cfg = manager.get(auth.agent);
  if (!cfg || cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).appBackgroundTasks) return null;
  const runtime = manager.runtime(auth.agent);
  return runtime?.runner.token === auth.token ? runtime : null;
}

function serverFor(manager, req) {
  const server = new Server({ name: 'mousecrew-background', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const check = validators.get(params.name);
      if (!check) throw new Error(`Unknown background tool: ${params.name}`);
      const checked = check(params.arguments ?? {});
      if (!checked.valid) throw new Error(`后台任务参数不对：${checked.errorMessage}`);
      const runtime = owner(manager, req);
      if (!runtime) throw new Error('当前窗口的后台任务访问已失效。');
      const value = await runtime.runner.background.execute(runtime, params.name, checked.data);
      return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  });
  return server;
}

function createBackgroundMcpRouter({ manager, requireToken }) {
  const router = express.Router();
  router.use(PATH, requireToken, (req, res, next) => {
    if (!owner(manager, req)) return res.status(403).json({ error: 'forbidden' });
    return next();
  });
  router.post(PATH, async (req, res) => {
    const server = serverFor(manager, req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({
        jsonrpc: '2.0', error: { code: -32603, message: '后台任务工具暂时不可用。' }, id: null,
      });
    }
  });
  for (const method of ['get', 'delete']) router[method](PATH, (_req, res) => res.status(405).json({
    jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
  }));
  return router;
}

module.exports = createBackgroundMcpRouter;
