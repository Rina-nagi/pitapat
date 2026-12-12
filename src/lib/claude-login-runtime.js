const ClaudeLogin = require('./ClaudeLogin');
const ClaudeExecutable = require('./ClaudeExecutable');
const ClaudeLoginExpiry = require('./claude-login-expiry');
const LoginService = require('./LoginService');
const ACP_LOGINS = require('./acp-providers');

function createClaudeLoginRuntime({ claudeLogin, loginExpiry, phonePush, logbook }) {
  const login = claudeLogin || new ClaudeLogin({ locator: new ClaudeExecutable() });
  const expiry = loginExpiry || new ClaudeLoginExpiry({
    provider: configDir => login.provider(configDir),
    notify: (...args) => phonePush.notify(...args),
    log: text => logbook.append({ level: 'warn', kind: 'claude-login', text }),
  });
  return { claudeLogin: login, loginExpiry: expiry };
}

function createLoginService({
  pi, claudeLogin, acpLogins, claudeAccountsDir, connection, loginExpiry, manager,
}) {
  return new LoginService({
    pi,
    claude: claudeLogin,
    acp: acpLogins || Object.fromEntries(Object.entries(ACP_LOGINS).map(([provider, { login: Owner, description }]) => [
      provider,
      new Owner({ description: { id: provider, ...description }, dataDir: manager.deps?.dataDir, logbook: manager.deps?.logbook }),
    ])),
    claudeAccountsDir,
    connection,
    completed: ({ provider, configDir }) => {
      if (provider === 'claude') loginExpiry.complete(configDir);
    },
    windowConfig: id => manager.get(id),
    configDirForWindow: cfg => loginExpiry.configDir(cfg),
  });
}

module.exports = { createClaudeLoginRuntime, createLoginService };
