const access = {
  link: {
    login: {
      allowed: false,
      http: [
        ['GET', '/api/login/providers'], ['POST', '/api/login/providers'],
        ['PUT', '/api/login/providers/provider'], ['DELETE', '/api/login/providers/provider'],
        ['POST', '/api/login'], ['POST', '/api/login/relogin'],
        ['GET', '/api/login/state'], ['GET', '/api/login/events'],
        ['POST', '/api/login/prompts/prompt'], ['DELETE', '/api/login/prompts/prompt'],
        ['DELETE', '/api/login/login'], ['POST', '/api/login/models/probe'],
      ],
    },
    terminal: { allowed: false, ipc: 'openTerminal', http: [['POST', '/api/agent/:agent/shell']] },
    restartBackend: { allowed: false, ipc: 'restartBackend', http: [] },
    services: {
      allowed: false,
      http: [['GET', '/api/services'], ['GET', '/api/services/service/logs'], ['POST', '/api/services/service/restart']],
    },
    environment: { allowed: false, http: [['GET', '/api/agents/:agent/env'], ['PUT', '/api/agents/:agent/env']] },
    documents: {
      allowed: false,
      http: [
        ['PUT', '/api/workspaces/:workspace/docs/system'], ['DELETE', '/api/workspaces/:workspace/docs/system'],
        ['PUT', '/api/workspaces/:workspace/docs/user'], ['DELETE', '/api/workspaces/:workspace/docs/user'],
        ['PUT', '/api/workspaces/:workspace/docs/base'], ['DELETE', '/api/workspaces/:workspace/docs/base'],
        ['PUT', '/api/workspaces/:workspace/docs/mainAgent'], ['DELETE', '/api/workspaces/:workspace/docs/mainAgent'],
        ['PUT', '/api/workspaces/:workspace/docs/mainAgentInclude'],
        ['PUT', '/api/workspaces/:workspace/docs/claude'], ['DELETE', '/api/workspaces/:workspace/docs/claude'],
        ['PUT', '/api/workspaces/:workspace/docs/agents'], ['DELETE', '/api/workspaces/:workspace/docs/agents'],
      ],
    },
    fallback: {
      allowed: false,
      http: [['GET', '/api/main-agent/brains'], ['GET', '/api/main-agent/workspaces/:workspace/fallback'],
        ['PUT', '/api/main-agent/workspaces/:workspace/fallback']],
    },
    hooks: { allowed: false, http: [['POST', '/api/workspaces/:workspace/hooks/claude/move']] },
    mcp: {
      allowed: false,
      http: [['GET', '/api/mcp/external'], ['POST', '/api/mcp/external'], ['PATCH', '/api/mcp/external/:mcp'],
        ['DELETE', '/api/mcp/external/:mcp'], ['PUT', '/api/mcp/external/:mcp/enabled'],
        ['PUT', '/api/mcp/external/:mcp/workspaces/:workspace'], ['POST', '/api/mcp/external/:mcp/authorization'],
        ['DELETE', '/api/mcp/external/:mcp/authorization'], ['GET', '/api/mcp/external/:mcp/authorization']],
    },
    windowSettings: {
      allowed: true, presentation: 'phone',
      http: [['GET', '/api/login/models?provider=claude'], ['PATCH', '/api/agents/:agent/settings']],
    },
    phones: { allowed: false, http: [['GET', '/api/phone/phones']] },
    resetCredit: { allowed: false, http: [['POST', '/api/quota/codex/reset-credit']] },
    resources: { allowed: true, http: [['GET', '/api/device/resources'], ['GET', '/api/device/prerequisites']] },
    agents: {
      allowed: true,
      http: [['GET', '/api/agents/status'], ['GET', '/api/agent/:agent/history'], ['POST', '/api/agent/:agent/chat'],
        ['POST', '/api/agent/:agent/abort'], ['POST', '/api/agent/:agent/restart'], ['POST', '/api/agent/:agent/wake']],
    },
    logs: { allowed: true, http: [['GET', '/api/logs?limit=1']] },
    usage: { allowed: true, http: [['GET', '/api/usage'], ['GET', '/api/usage/rows?limit=1']] },
    workspace: {
      allowed: true,
      http: [['GET', '/api/workspaces'], ['GET', '/api/side-windows'], ['PATCH', '/api/workspaces/:workspace'],
        ['PUT', '/api/workspaces/:workspace/side-limit'], ['POST', '/api/workspaces/:workspace/archive']],
    },
  },
};

access.web = {
  ...access.link,
  documents: { ...access.link.documents, allowed: true },
  fallback: { ...access.link.fallback, allowed: true },
};

export default access;
