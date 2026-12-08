// usage-billing.js — the one place that decides whether a recorded model call
// is 'subscription', 'metered', or 'unknown'. The judgement for pi windows
// mirrors pi's own rule (oauth && pi's isSubscription mark), with the two
// exceptions pi itself documents: kimi-coding is subscription-backed even with
// an API key, and an Anthropic subscription is billed per token anyway. The
// pi-ai mark list is copied here and pinned by a test against the installed
// package — if a pi upgrade changes the marks, that test goes red.
//
// Claude windows have two signals (runners/claude-account.js keeps them per
// process). The init event's apiKeySource, probed against a local fake
// upstream (2026-10-14, claude 2.1.299): 'ANTHROPIC_API_KEY' for key auth,
// 'none' when no API key is in play — and 'none' is shared by a claude.ai
// login and ANTHROPIC_AUTH_TOKEN. The initialize reply's
// account.subscriptionType (probed 2026-11-21, claude 2.1.322) is only there
// for a claude.ai subscription login ('Claude Ultra'); ANTHROPIC_AUTH_TOKEN,
// ANTHROPIC_API_KEY and CLAUDE_CODE_OAUTH_TOKEN logins carry none. A key wins
// over a stored login, so the key is checked first; with neither signal the
// row is 'unknown', never a guess.
//
// ACP families say how they spend in their own description: 'points' draws on
// points the account pays for, so choosing it needs the same consent as metered;
// 'none' rides on the login's own plan.

const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');

const BILLING_VALUES = Object.freeze(['subscription', 'metered', 'unknown']);

// pi-ai marks these oauth providers isSubscription — minus anthropic, which
// pi itself warns is metered per token even on a subscription login.
const PI_OAUTH_SUBSCRIPTION = new Set([
  'openai', 'openai-codex', 'github-copilot', 'meta', 'xai',
]);

// Among subscription-marked providers, pi defines this one with oauth only.
// Its billing is therefore known before a window has started and probed credentials.
const PI_OAUTH_ONLY = new Set(['openai-codex']);

// kimi-coding is "subscription-backed despite using API-key authentication"
// (pi's own comment), whatever the credential type is.
const PI_ALWAYS_SUBSCRIPTION = new Set(['kimi-coding']);

// pi's interactive mode warns that an Anthropic subscription login is charged
// per token — always metered, whatever the credential type is.
const PI_ALWAYS_METERED = new Set(['anthropic']);

function piAuthType(credential) {
  if (credential === 'oauth') return 'oauth';
  if (credential === 'key' || credential === 'environment') return 'api_key';
  return null;
}

function classifyPiBilling(provider, authType) {
  if (typeof provider !== 'string' || !provider) return 'unknown';
  if (PI_ALWAYS_SUBSCRIPTION.has(provider)) return 'subscription';
  if (PI_ALWAYS_METERED.has(provider)) return 'metered';
  if (authType == null) {
    if (PI_OAUTH_ONLY.has(provider)) return 'subscription';
    return PI_OAUTH_SUBSCRIPTION.has(provider) ? 'unknown' : 'metered';
  }
  if (authType === 'oauth') return PI_OAUTH_SUBSCRIPTION.has(provider) ? 'subscription' : 'metered';
  if (authType === 'api_key') return 'metered';
  return 'unknown';
}

function classifyAcpBilling(provider) {
  const billing = Object.hasOwn(ACP_PROVIDERS, provider) ? ACP_PROVIDERS[provider].billing : null;
  if (billing === 'points') return 'metered';
  if (billing === 'none') return 'subscription';
  return 'unknown';
}

function classifyClaudeBilling(apiKeySource, subscriptionType) {
  if (apiKeySource === 'ANTHROPIC_API_KEY') return 'metered';
  if (typeof subscriptionType === 'string' && subscriptionType) return 'subscription';
  return 'unknown';
}

module.exports = {
  BILLING_VALUES,
  PI_OAUTH_SUBSCRIPTION,
  PI_OAUTH_ONLY,
  PI_ALWAYS_SUBSCRIPTION,
  PI_ALWAYS_METERED,
  piAuthType,
  classifyPiBilling,
  classifyAcpBilling,
  classifyClaudeBilling,
};
