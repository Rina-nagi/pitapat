const test = require('node:test');
const assert = require('node:assert/strict');
const {
  washRule, autoWashSettings, validateAutoWash, thresholdReached, prewriteThresholdReached, washLimit,
} = require('../src/lib/auto-wash');

const claude = { runner: 'claude', transport: 'local', model: 'opus' };
const pi = provider => ({ runner: 'pi', transport: 'local', pi: { provider, model: 'test' } });

test('wash rules come from runner/provider and explicit model tier, never contextLimit', () => {
  assert.deepEqual(washRule({ ...claude, contextLimit: 1000000 }), {
    modes: ['tokens'], fixedLimit: 150000, hintTokens: 150000, hintOnlyWhenOff: true,
  });
  assert.deepEqual(washRule({ ...claude, model: 'opus[1m]', contextLimit: 200000 }), {
    modes: ['tokens'], fixedLimit: null, hintTokens: 800000, hintOnlyWhenOff: false,
  });
  for (const model of [' opus[1M] ', 'sonnet [1m]', 'claude-sonnet-4-6[1m]']) {
    assert.equal(washRule({ ...claude, model }).fixedLimit, null);
  }
  for (const model of ['sonnet', 'claude-sonnet-5-5', 'opus[ 1m ]', 'opus[1 m]']) {
    assert.equal(washRule({ ...claude, model }).fixedLimit, 150000);
  }
  assert.deepEqual(washRule(pi('openai-codex')).modes, ['compactions']);
  for (const provider of ['kimi-coding', 'deepseek', 'moonshotai', 'unknown']) {
    assert.deepEqual(washRule(pi(provider)).modes, ['tokens', 'compactions']);
  }
  for (const cfg of [{ runner: 'exec' }, { ...claude, transport: 'remote' }]) {
    assert.deepEqual(washRule(cfg), { modes: [], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false });
  }
});

test('explicit settings reject wrong units, fixed limits and malformed values', () => {
  const setting = { enabled: true, by: 'tokens', limit: 150000 };
  assert.equal(validateAutoWash(setting, claude), null);
  assert.match(validateAutoWash({ ...setting, limit: 200000 }, claude), /150000/);
  assert.match(validateAutoWash(setting, pi('openai-codex')), /compactions/);
  assert.equal(validateAutoWash(setting, pi('deepseek')), null);
  assert.equal(validateAutoWash({ enabled: true, by: 'compactions', limit: 2 }, pi('deepseek')), null);
  for (const limit of [null, 0, -1, 1.5, '150000', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(validateAutoWash({ ...setting, limit }, claude));
  }
  for (const value of [null, [], {}, { ...setting, enabled: 1 }, { ...setting, surprise: true }]) {
    assert.ok(validateAutoWash(value, claude));
  }
});

test('new windows are off; fixed Claude tiers normalize stored limits to the fixed line', () => {
  assert.equal(autoWashSettings(claude).autoWash.enabled, false);
  assert.equal(autoWashSettings(claude).autoWash.limit, 150000);
  assert.equal(autoWashSettings(pi('openai-codex')).autoWash.by, 'compactions');
  assert.equal(autoWashSettings(pi('deepseek')).autoWash.limit, 200000);
  const autoWash = { enabled: true, by: 'tokens', limit: 800000 };
  assert.equal(autoWashSettings({ ...claude, model: 'opus[1m]', autoWash }).autoWashActive, true);
  assert.deepEqual(autoWashSettings({ ...claude, autoWash }).autoWash, {
    enabled: true, by: 'tokens', limit: 150000,
  });
  assert.equal(autoWashSettings({ ...claude, autoWash }).autoWashActive, true);
  assert.deepEqual(autoWashSettings({
    ...claude, autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  }).autoWash, { enabled: true, by: 'tokens', limit: 150000 });
});

test('threshold uses measured context only; unknown values never trigger', () => {
  const cfg = { ...claude, autoWash: { enabled: true, by: 'tokens', limit: 150000 } };
  for (const tokens of [null, undefined, NaN, 149999]) {
    assert.equal(thresholdReached(cfg, { context: { tokens } }), false);
  }
  assert.equal(thresholdReached(cfg, { context: { tokens: 150000 } }), true);
  assert.equal(thresholdReached({ ...cfg, autoWash: { ...cfg.autoWash, enabled: false } }, { context: { tokens: 300000 } }), false);
  assert.equal(thresholdReached({ ...pi('openai-codex'), autoWash: cfg.autoWash }, { context: { tokens: 300000 } }), false);
  assert.equal(thresholdReached({ ...pi('deepseek'), autoWash: { ...cfg.autoWash, limit: 200000 } }, { context: { tokens: 200000 } }), true);
  const byCompactions = { ...pi('deepseek'), autoWash: { enabled: true, by: 'compactions', limit: 2 } };
  assert.equal(thresholdReached(byCompactions, { compactions: 1 }), false);
  assert.equal(thresholdReached(byCompactions, { compactions: 2 }), true);
});

test('token wash enters the prewrite band 30000 tokens before rotation and stays eligible after it', () => {
  const cfg = {
    ...pi('deepseek'),
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  };
  assert.equal(prewriteThresholdReached(cfg, { context: { tokens: 169999 } }), false);
  assert.equal(prewriteThresholdReached(cfg, { context: { tokens: 170000 } }), true);
  assert.equal(prewriteThresholdReached(cfg, { context: { tokens: 199999 } }), true);
  assert.equal(prewriteThresholdReached(cfg, { context: { tokens: 200000 } }), true);
  const claudeCfg = { ...claude, autoWash: { enabled: true, by: 'tokens', limit: 200000 } };
  assert.equal(prewriteThresholdReached(claudeCfg, { context: { tokens: 119999 } }), false);
  assert.equal(prewriteThresholdReached(claudeCfg, { context: { tokens: 120000 } }), true);
  assert.equal(prewriteThresholdReached(claudeCfg, { context: { tokens: 149999 } }), true);
  assert.equal(prewriteThresholdReached(claudeCfg, { context: { tokens: 150000 } }), true);
  const million = {
    ...claude, model: 'opus[1m]',
    autoWash: { enabled: true, by: 'tokens', limit: 40000 },
  };
  assert.equal(prewriteThresholdReached(million, { context: { tokens: 9999 } }), false);
  assert.equal(prewriteThresholdReached(million, { context: { tokens: 10000 } }), true);
  assert.equal(prewriteThresholdReached(million, { context: { tokens: 39999 } }), true);
  assert.equal(prewriteThresholdReached(million, { context: { tokens: 40000 } }), true);
  assert.equal(prewriteThresholdReached({
    ...cfg, autoWash: { enabled: true, by: 'compactions', limit: 2 },
  }, { context: { tokens: 180000 }, compactions: 1 }), false);
  assert.equal(prewriteThresholdReached({
    ...cfg, autoWash: { ...cfg.autoWash, enabled: false },
  }, { context: { tokens: 180000 } }), false);
});

test('an ACP window prewrites 30000 tokens before its real wash line, the window share when that is lower', () => {
  const acp = provider => ({ runner: 'acp', transport: 'local', acp: { provider },
    autoWash: { enabled: true, by: 'tokens', limit: 200000 } });
  for (const provider of ['kiro', 'antigravity']) {
    const status = tokens => ({ context: { tokens, window: 200000 } });
    assert.equal(washLimit(acp(provider), status(0)), 140000, 'the wash line is 70% of a 200k window');
    assert.equal(prewriteThresholdReached(acp(provider), status(109999)), false, provider);
    assert.equal(prewriteThresholdReached(acp(provider), status(110000)), true, `${provider}: ahead of the 140k wash`);
    assert.equal(prewriteThresholdReached(acp(provider), status(139999)), true, provider);
    const wide = { context: { tokens: 169999, window: 1000000 } };
    assert.equal(prewriteThresholdReached(acp(provider), wide), false, 'a wide window keeps the set limit');
    assert.equal(prewriteThresholdReached(acp(provider), { context: { tokens: 170000, window: 1000000 } }), true);
  }
  assert.equal(prewriteThresholdReached({ runner: 'acp', transport: 'local',
    autoWash: { enabled: true, by: 'tokens', limit: 200000 } }, { context: { tokens: 199999, window: 200000 } }), false,
  'a window naming no family has no prewrite');
});

test('Pi compaction wash prewrites only on the penultimate count near Pi own line', () => {
  const cfg = {
    ...pi('openai-codex'),
    autoWash: { enabled: true, by: 'compactions', limit: 2 },
  };
  const context = { window: 200_000, tokens: 83_616 };
  assert.equal(prewriteThresholdReached(cfg, { compactions: 0, context }, 16_384), false);
  assert.equal(prewriteThresholdReached(cfg, {
    compactions: 1, context: { ...context, tokens: 83_615 },
  }, 16_384), false);
  assert.equal(prewriteThresholdReached(cfg, { compactions: 1, context }, 16_384), true);
  assert.equal(prewriteThresholdReached(cfg, { compactions: 2, context }, 16_384), false);
  for (const [status, reserve] of [
    [{ compactions: 1, context: { tokens: 83_616 } }, 16_384],
    [{ compactions: 1, context: { ...context, tokens: undefined } }, 16_384],
    [{ compactions: 1, context }, null],
  ]) assert.equal(prewriteThresholdReached(cfg, status, reserve), false);
  assert.equal(prewriteThresholdReached({
    ...cfg, autoWash: { ...cfg.autoWash, enabled: false },
  }, { compactions: 1, context }, 16_384), false);
});

test('Kiro她设的线高过压缩点：按七成判，不改写设置', () => {
  const cfg = { runner: 'acp', transport: 'local', acp: { provider: 'kiro' },
    autoWash: { enabled: true, by: 'tokens', limit: 190000 } };
  assert.deepEqual(washRule(cfg).modes, ['tokens']);
  assert.equal(washRule(cfg).fixedLimit, null);
  assert.equal(washRule(cfg).hintTokens, null);
  assert.equal(validateAutoWash(cfg.autoWash, cfg), null);
  assert.equal(thresholdReached(cfg, { context: { window: 200000, tokens: 139999 } }), false);
  assert.equal(thresholdReached(cfg, { context: { window: 200000, tokens: 140000 } }), true);
  assert.equal(washLimit(cfg, { context: { window: 200000, tokens: 2000 } }), 140000);
  assert.equal(washLimit(cfg, { context: { tokens: 2000 } }), 190000);
  assert.equal(washLimit({ ...cfg, autoWash: { ...cfg.autoWash, enabled: false } }, { context: { window: 200000 } }), null);
  assert.equal(washLimit({ ...cfg, autoWash: { ...cfg.autoWash, by: 'compactions', limit: 2 } }, { context: { window: 200000 } }), null);
  assert.equal(autoWashSettings(cfg).autoWash.limit, 190000);
  assert.equal(cfg.autoWash.limit, 190000);
  const lower = { ...cfg, autoWash: { ...cfg.autoWash, limit: 91001 } };
  assert.equal(thresholdReached(lower, { context: { window: 200000, tokens: 91000 } }), false);
  assert.equal(thresholdReached(lower, { context: { window: 200000, tokens: 91001 } }), true);
});

test('pi带窗口大小、数在七成和她的线之间：不到线，不套Kiro压缩点', () => {
  const cfg = { ...pi('deepseek'), autoWash: { enabled: true, by: 'tokens', limit: 190000 } };
  const context = { window: 200000, tokens: 153271 };
  assert.ok(context.tokens > context.window * 0.7 && context.tokens < cfg.autoWash.limit);
  assert.equal(thresholdReached(cfg, { context }), false);
  assert.equal(thresholdReached(cfg, { context: { ...context, tokens: 190000 } }), true);
});
