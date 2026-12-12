'use strict';

const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema, CancelledNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');
const failureReason = require('../lib/external-mcp-failure');
const { secretValues, allowedForWindow: allowed } = require('../lib/external-mcp-entry');

function caller(req) {
  const auth = req.mousecrewAuth;
  if (auth?.kind !== 'scoped' || auth.scope !== 'agent-process' || !auth.token) return null;
  return { agent: auth.agent, token: auth.token };
}

function createExternalMcpRouter({ hub, store, manager, requireToken } = {}) {
  const router = express.Router();
  const activeCalls = new Map();
  const secretsFor = entry => [...secretValues(entry), ...secretValues(store.get(entry.id).entry)];
  router.use('/mcp/ext/:id', requireToken);

  function serverFor(entry, identity) {
    const server = new Server(
      { name: `mousecrew-external-${entry.name}`, version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      try {
        return { tools: await hub.listTools(entry.id, identity.token) };
      } catch {
        return { tools: [] };
      }
    });
    const keyForCall = requestId => JSON.stringify([identity.token, entry.id, requestId]);
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const key = keyForCall(extra.requestId);
      activeCalls.set(key, server);
      try {
        return await hub.callTool(entry.id, identity.token, request.params, extra.signal);
      } catch (error) {
        if (Number.isSafeInteger(error.code)) throw failureReason.rpcError(error, secretsFor(entry));
        const status = hub.statusFor(entry.id);
        const reason = status.reason
          ? status.reason
          : failureReason({ error, secrets: secretsFor(entry) });
        return { content: [{ type: 'text', text: reason }], isError: true };
      } finally {
        if (activeCalls.get(key) === server) activeCalls.delete(key);
      }
    });
    server.setNotificationHandler(CancelledNotificationSchema, async notification => {
      await activeCalls.get(keyForCall(notification.params.requestId))?.close();
    });
    return server;
  }

  router.post('/mcp/ext/:id', async (req, res) => {
    const identity = caller(req);
    if (!identity) return res.status(401).json({ error: 'unauthorized' });
    const entry = store.get(req.params.id).entry;
    const cfg = manager.get(identity.agent);
    if (!entry || !allowed(entry, cfg)) {
      hub.closeWindowEntry(identity.token, req.params.id);
      return res.status(entry ? 403 : 404).json({ error: entry ? 'forbidden' : 'not_found' });
    }
    const configured = hub.entryFor(identity.token, entry.id);
    if (!configured) return res.status(403).json({ error: 'not_configured_for_session' });
    hub.prepareWindow(identity.token);
    const server = serverFor(configured, identity);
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
          jsonrpc: '2.0',
          error: { code: -32603, message: failureReason({ error, secrets: secretsFor(entry) }) },
          id: null,
        });
      }
    }
    return undefined;
  });

  for (const method of ['get', 'delete']) {
    router[method]('/mcp/ext/:id', (_req, res) => res.status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    }));
  }

  return router;
}

module.exports = createExternalMcpRouter;
module.exports.allowed = allowed;
module.exports.callerIdentity = caller;