import { effortLevels, providerRunner, providerUsesPoints, validEffort } from '../../../kit/launch-options.mjs';

export default function loginDefaultModel(brain, providers) {
  if (!brain) return { reason: '这个工作区还没设默认模型（可以让主 agent 替你设）' };
  if (typeof brain !== 'object' || Array.isArray(brain) || Object.keys(brain).some(key => !['runner', 'provider', 'model', 'account', 'effort', 'permissions'].includes(key))
    || !['claude', 'pi', 'acp'].includes(brain.runner) || typeof brain.provider !== 'string' || !brain.provider.trim()
    || ((!providerUsesPoints(brain.provider) || (brain.model !== undefined && brain.model !== '')) && (typeof brain.model !== 'string' || !brain.model.trim()))
    || brain.runner !== providerRunner(brain.provider) || (brain.runner !== 'claude' && brain.account !== undefined)
    || (brain.account !== undefined && (typeof brain.account !== 'string' || !brain.account.trim()))
    || (brain.permissions !== undefined && !['ask', 'never'].includes(brain.permissions))
    || (brain.effort !== undefined && !(brain.runner === 'acp' ? validEffort(brain.effort, brain.runner) : effortLevels(brain.provider).includes(brain.effort)))) return { reason: '默认模型的设置读不懂' };
  const provider = providers.find(item => item.id === brain.provider), name = provider?.name || brain.provider;
  const loggedIn = brain.runner === 'claude' && brain.account ? provider?.accounts?.some(account => account.id === brain.account && account.loggedIn) : provider?.loggedIn;
  if (!loggedIn || provider?.installed === false) return { reason: `${name} 在这台设备上没登录` };
  const points = providerUsesPoints(brain.provider);
  const metered = points || (brain.runner === 'pi' && provider.credential !== 'oauth');
  const authType = points ? 'oauth' : metered ? 'api_key' : 'oauth';
  if (!provider.authTypes?.includes(authType)) return { reason: '默认模型的设置读不懂' };
  return { brain, provider, metered, points, authType, label: `用工作区默认模型（${name} · ${brain.model || 'auto'}）` };
}
