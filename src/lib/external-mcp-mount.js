'use strict';

const path = require('node:path');
const McpConfig = require('./McpConfig');
const { createSay } = require('./logbook');
const ExternalMcpStore = require('./ExternalMcpStore');
const { importClaudeCodeMcp } = require('./external-mcp-import');
const ExternalMcpHub = require('./ExternalMcpHub');
const ExternalMcpAuthorization = require('./ExternalMcpAuthorization');
const ExternalMcpTokens = require('./ExternalMcpTokens');
const createAuthorizationRouter = require('../routes/external-mcp-authorization');
const createExternalMcpSettingsRouter = require('../routes/external-mcp-settings');
const createExternalMcpRouter = require('../routes/external-mcp');

const WINDOW_RUNNERS = new Set(['claude', 'pi', 'acp']);

function baseUrlFor(config) {
  if (config.crewMcp?.url) return config.crewMcp.url;
  if (config.host && config.port) return `http://${config.host}:${config.port}/mcp/crew`;
  return null;
}

function externalServersFor(snapshot, cfg, baseUrl) {
  if (!baseUrl || cfg.transport !== 'local' || !WINDOW_RUNNERS.has(cfg.runner) || !cfg.workspace) return [];
  return snapshot.entries
    .filter(entry => entry.enabled && entry.workspaceIds.includes(cfg.workspace))
    .map(entry => ({
      id: entry.id,
      name: entry.name,
      url: new URL(`/mcp/ext/${encodeURIComponent(entry.id)}`, baseUrl).href,
    }));
}

function createExternalMcp({ config, manager, requireToken, scopedTokens, privateFiles } = {}) {
  const dataDir = path.dirname(path.resolve(config.tokenFile));
  const store = new ExternalMcpStore({
    file: path.join(dataDir, 'external-mcp.json'),
    privateFiles,
  });
  const say = createSay({ logbook: manager?.deps?.logbook, kind: 'external-mcp' });
  importClaudeCodeMcp({ store, windows: manager?.list?.() || [], say });
  const authorization = new ExternalMcpAuthorization({
    store, port: () => config.port, onAuthorized: id => hub.resetAuthorization(id),
  });
  const tokens = new ExternalMcpTokens({ store, authorization });
  const hub = new ExternalMcpHub({ store, manager, dataDir, scopedTokens, tokens, authorization });
  const baseUrl = baseUrlFor(config);
  const createMcpConfig = (cfg, context = {}) => {
    const snapshot = store.read();
    const externalMcp = snapshot.error ? [] : externalServersFor(snapshot, cfg, baseUrl);
    return new McpConfig(cfg, {
      ...context, externalMcp,
      onExternalServers: (servers) => {
        const selected = new Set(servers.map(server => server.id));
        hub.registerWindow(snapshot.entries.filter(entry => selected.has(entry.id)), cfg, context.processAccess?.token);
      },
    });
  };
  return {
    store,
    hub,
    authorization,
    tokens,
    close() {
      authorization.close();
      tokens.close();
      return hub.close();
    },
    createMcpConfig,
    authorizationRouter: createAuthorizationRouter({ authorization, requireToken }),
    settingsRouter: createExternalMcpSettingsRouter({
      store, hub, manager, requireToken, workspaces: () => config.workspaces || [],
    }),
    relayRouter: createExternalMcpRouter({ hub, store, manager, requireToken }),
  };
}

function installExternalMcp(app, options) {
  const external = createExternalMcp(options);
  app.use(external.settingsRouter);
  app.use(external.authorizationRouter);
  app.use(external.relayRouter);
  const { manager } = options;
  if (manager?.once) {
    manager.setMaxListeners(manager.getMaxListeners() + 1);
    manager.once('manager:destroy', ({ waitFor }) => {
      waitFor('外部 MCP 中转', external.close());
    });
  }
  if (manager?.deps) manager.deps.createMcpConfig = external.createMcpConfig;
  for (const runtime of manager?.instances?.values?.() || []) {
    if (runtime.runner) runtime.runner.createMcpConfig = external.createMcpConfig;
  }
  return external;
}

module.exports = installExternalMcp;
module.exports.createExternalMcp = createExternalMcp;
module.exports.externalServersFor = externalServersFor;
module.exports.baseUrlFor = baseUrlFor;