const { windowRequestFor } = require('./runners/window-config');
const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');

function acpError(message, code, provider, extra = {}) {
  return Object.assign(new Error(message), { code, provider, ...extra });
}

async function authorizeLoginWindow({ pi, claude, acp, windowStartup }, args, { runner, interaction, claudeConfigDir, options }) {
  const provider = args.provider;
  if (runner === 'acp') {
    const owner = acp[provider];
    if (!owner) throw new TypeError(`unknown ACP provider ${provider}`);
    const status = await owner.provider();
    const name = status.name || ACP_PROVIDERS[provider]?.name || provider;
    if (!status.installed) windowStartup(provider);
    if (!status.loggedIn) {
      throw acpError(`${name} 没登录，请先在终端登录，再重新读取登录状态。`, 'acp_not_logged_in', provider);
    }
    if ((options.model || args.modelId) && !owner.acceptsModel?.(options.model || args.modelId) && !(await owner.listModels()).some(item => item.id === (options.model || args.modelId))) {
      throw Object.assign(new TypeError(`${name} 没有这个型号，请重新读取型号清单。`), { code: 'acp_model_unknown', provider });
    }
    return { runner, ...windowRequestFor(runner, { provider, model: options.model || args.modelId }, { login: { acpWindowStartup: windowStartup } }) };
  }
  return runner === 'claude'
    ? claude.login(interaction, claudeConfigDir)
    : pi.login(provider, args.authType, interaction, args.modelId, { replace: args.replace === true });
}

module.exports = authorizeLoginWindow;
