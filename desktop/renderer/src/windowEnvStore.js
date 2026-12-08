import { createRetainedSelection } from './retainedSelection.js';
import { readWindowEnvRules } from './windowEnvRules.js';

export function readEnv(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some(value => typeof value !== 'string')) throw Error('环境变量的内容读不完整。');
  return env;
}

export function safeMessage(error, values) {
  const messages = [error?.message, ...(Array.isArray(error?.details) ? error.details : [])].filter(value => typeof value === 'string');
  const secrets = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
  return [...new Set(messages)].map(message => secrets.reduce((text, value) => text.split(value).join('[已隐藏]'), message)).join('\n');
}

export function createWindowEnvStore(client, windowId) {
  const store = createRetainedSelection({ revision: () => client, initial: { error: '' }, cacheLimit: 0,
    project: ({ readKind, data, error }) => ({ loading: readKind !== null, data, error }) });
  store.select(windowId);
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    read: () => store.run('environment', async ({ readStep, commit }) => {
      const result = await readStep(() => client.api(`/api/agents/${encodeURIComponent(windowId)}/env`));
      commit({ rules: readWindowEnvRules(result.rules), env: readEnv(result.env) });
    }, { onError(error, { publish }) {
      publish({ error: error?.message?.includes('这个窗口不属于工作区') ? '这个窗口不属于工作区，不能配环境变量。' : `读不到环境变量。${typeof error?.status === 'number' ? safeMessage(error, []) : ''}` });
    } }),
  };
}
