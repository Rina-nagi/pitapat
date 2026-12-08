export const DEFAULT_ACCOUNT = '默认号';

const providerRow = (providers, provider) => (providers || []).find(item => item?.id === provider);

const hasAccounts = (providers, provider) => Array.isArray(providerRow(providers, provider)?.accounts);

export function accountName(providers, { provider, account }) {
  if (!account) return DEFAULT_ACCOUNT;
  return providerRow(providers, provider)?.accounts?.find(item => item.id === account)?.name || account;
}

export function knownAccountName(providers, brain) {
  return brain.account || hasAccounts(providers, brain.provider) ? accountName(providers, brain) : null;
}
