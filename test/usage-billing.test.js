// usage-billing.test.js — the subscription/metered/unknown judgement itself.
// The pi-side rule mirrors pi's own isSubscription marks, with the two
// exceptions pi documents (kimi-coding is subscription-backed even with an API
// key; an Anthropic subscription is charged per token anyway). A drift guard
// re-reads the marks from the installed pi-ai package: if a pi upgrade changes
// them, that test goes red instead of the rule silently rotting.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  BILLING_VALUES,
  PI_OAUTH_SUBSCRIPTION,
  PI_OAUTH_ONLY,
  PI_ALWAYS_SUBSCRIPTION,
  PI_ALWAYS_METERED,
  classifyPiBilling,
  classifyAcpBilling,
  classifyClaudeBilling,
} = require('../src/lib/usage-billing');
const { ACP_PROVIDERS } = require('../kit/acp-providers.mjs');

test('ACP families: billing comes from each description, an unknown family stays unknown', () => {
  assert.equal(classifyAcpBilling('kiro'), 'metered');
  assert.equal(classifyAcpBilling('antigravity'), 'subscription');
  assert.equal(classifyAcpBilling('no-such-family'), 'unknown');
  assert.equal(classifyAcpBilling('constructor'), 'unknown');
  for (const family of Object.keys(ACP_PROVIDERS)) {
    assert.notEqual(classifyAcpBilling(family), 'unknown', `${family} declares a billing value nobody reads`);
  }
});

test('pi windows: every cell of the judgement', () => {
  // oauth + marked subscription ⇒ subscription
  assert.equal(classifyPiBilling('openai', 'oauth'), 'subscription');
  assert.equal(classifyPiBilling('openai-codex', 'oauth'), 'subscription');
  assert.equal(classifyPiBilling('openai', 'api_key'), 'metered');
  assert.equal(classifyPiBilling('github-copilot', 'oauth'), 'subscription');
  // kimi-coding is subscription whatever the credential type (its own comment)
  assert.equal(classifyPiBilling('kimi-coding', 'api_key'), 'subscription');
  assert.equal(classifyPiBilling('kimi-coding', 'oauth'), 'subscription');
  // api_key everywhere else ⇒ metered
  assert.equal(classifyPiBilling('deepseek', 'api_key'), 'metered');
  // oauth without the mark (openrouter, radius) ⇒ metered
  assert.equal(classifyPiBilling('openrouter', 'oauth'), 'metered');
  assert.equal(classifyPiBilling('radius', 'oauth'), 'metered');
  // anthropic is metered even on a subscription login (pi's own warning)
  assert.equal(classifyPiBilling('anthropic', 'oauth'), 'metered');
  assert.equal(classifyPiBilling('anthropic', 'api_key'), 'metered');
  // openai-codex has only oauth in pi's provider definition, so it is known before startup
  assert.equal(classifyPiBilling('openai-codex', null), 'subscription');
  assert.equal(classifyPiBilling('openai-codex', undefined), 'subscription');
  // without a probe, providers whose oauth/key outcomes agree are still known
  assert.equal(classifyPiBilling('anthropic', null), 'metered');
  assert.equal(classifyPiBilling('deepseek', null), 'metered');
  assert.equal(classifyPiBilling('some-stranger', null), 'metered');
  // mixed-auth providers whose outcomes differ still need the actual credential type
  assert.equal(classifyPiBilling('openai', null), 'unknown');
  assert.equal(classifyPiBilling('some-stranger', 'api_key'), 'metered', 'a stranger with a key is still metered');
  assert.equal(classifyPiBilling('', 'oauth'), 'unknown');
  assert.equal(classifyPiBilling(null, 'oauth'), 'unknown');
});

test('claude windows: a key in play is metered, a named plan is subscription, nothing else is guessed', () => {
  // 'none' = no ANTHROPIC_API_KEY in play — a claude.ai login AND
  // ANTHROPIC_AUTH_TOKEN both report it; only the initialize reply's
  // subscriptionType tells the subscription login apart.
  assert.equal(classifyClaudeBilling('none', 'Claude Ultra'), 'subscription');
  assert.equal(classifyClaudeBilling(null, 'Claude Max'), 'subscription', 'the plan may land before the first init event');
  assert.equal(classifyClaudeBilling('ANTHROPIC_API_KEY', 'Claude Ultra'), 'metered', 'a key wins over a stored login');
  assert.equal(classifyClaudeBilling('ANTHROPIC_API_KEY', null), 'metered');
  assert.equal(classifyClaudeBilling('none', null), 'unknown');
  assert.equal(classifyClaudeBilling('none', ''), 'unknown');
  assert.equal(classifyClaudeBilling('none', { name: 'max' }), 'unknown');
  assert.equal(classifyClaudeBilling('user', undefined), 'unknown');
  assert.equal(classifyClaudeBilling(null, null), 'unknown');
  assert.equal(classifyClaudeBilling(undefined, undefined), 'unknown');
});

test('the copied isSubscription marks match the installed pi-ai package (drift guard)', () => {
  const packageRoots = [
    path.join(__dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-ai'),
    path.join(__dirname, '..', 'desktop', 'node_modules', '@earendil-works',
      'pi-coding-agent', 'node_modules', '@earendil-works', 'pi-ai'),
  ];
  const packageRoot = packageRoots.find(candidate => fs.existsSync(candidate));
  assert.ok(packageRoot, `could not find installed pi-ai in ${packageRoots.join(', ')}`);
  const providersDir = path.join(packageRoot, 'dist', 'providers');
  const marked = new Set();
  const oauthOnly = new Set();
  for (const file of fs.readdirSync(providersDir)) {
    if (!file.endsWith('.js') || file.endsWith('.models.js') || file === 'all.js') continue;
    const text = fs.readFileSync(path.join(providersDir, file), 'utf8');
    const id = text.match(/\bid:\s*["']([^"']+)["']/)?.[1];
    if (id && /isSubscription:\s*true/.test(text)) {
      marked.add(id);
      if (!/\bapiKey:/.test(text)) oauthOnly.add(id);
    }
  }
  assert.ok(marked.size >= 4, `expected to read the marks from pi-ai, got ${[...marked]}`);
  const ours = new Set([...PI_OAUTH_SUBSCRIPTION, ...PI_ALWAYS_SUBSCRIPTION, ...PI_ALWAYS_METERED]);
  assert.deepEqual([...marked].sort(), [...ours].sort(),
    'pi-ai changed its isSubscription marks — revisit usage-billing.js');
  assert.deepEqual([...oauthOnly].sort(), [...PI_OAUTH_ONLY].sort(),
    'pi-ai changed which subscription providers are oauth-only — revisit usage-billing.js');
  assert.deepEqual(BILLING_VALUES, ['subscription', 'metered', 'unknown']);
});
