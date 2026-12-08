const test = require('node:test');
const assert = require('node:assert/strict');
const { parseExtraArgs, validateExtraArgs, launchOptions, launchPreview, formatArgs } = require('../kit/launch-options.mjs');

test('quoted arguments round-trip without shell evaluation or lost empty values', () => {
  const values = ['--name', 'two words', '', "apostrophe's", '$HOME', '$(touch /tmp/no)', 'a\\b'];
  assert.deepEqual(parseExtraArgs(formatArgs(values)), values);
  assert.deepEqual(parseExtraArgs('--label "two words" --empty \'\''), ['--label', 'two words', '--empty', '']);
  for (const value of ['"unclosed', 'tail\\', [1], {}, 'a\0b']) assert.throws(() => parseExtraArgs(value));
});
test('managed protocol, session, approval and model options cannot be overridden', () => {
  for (const value of ['--mode=rpc', '--resume old', '-rold', '--permission-mode default', '--dangerously-skip-permissions', '--mcp-config x', '--no-extensions', '-eplugin', '--mousecrew-approval-policy={}', '--model x', '--thinking high', '--no-approve', '-t read', '--settings config.json', '--']) {
    assert.throws(() => validateExtraArgs(value), /managed by the app/);
  }
  assert.deepEqual(validateExtraArgs('--max-turns 4'), ['--max-turns', '4']);
  assert.throws(() => launchOptions({ workDir: 'relative' }), /absolute/);
  assert.throws(() => launchOptions({ effort: 'bogus' }));
});
test('provider-specific preview has real model and effort flags, with no fictitious Pi yolo', () => {
  assert.equal(launchPreview({ provider: 'claude', model: 'sonnet[1m]', effort: 'high', permissions: 'never', extraArgs: '--max-turns 4' }), "claude --model 'sonnet[1m]' --effort high --dangerously-skip-permissions --max-turns 4");
  assert.equal(launchPreview({ provider: 'openai-codex', selectedModel: 'old', model: 'new', effort: 'xhigh', permissions: 'never' }), 'pi --provider openai-codex --model new --thinking xhigh');
});

test('a provider named like an Object.prototype key is not mistaken for an ACP family', () => {
  // `ACP_PROVIDERS['constructor']` must not read the inherited Object.prototype.constructor (B3).
  for (const provider of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    assert.equal(launchPreview({ provider, selectedModel: 'fixture-model' }), `pi --provider ${provider} --model fixture-model`);
  }
});

test('bracket model IDs stay literal through normalization, quoted preview, and parsed argv', () => {
  for (const model of ['claude-sonnet-4-6[1m]', 'claude-opus-4-6[1M]']) {
    assert.equal(launchOptions({ model }).model, model);
    assert.deepEqual(parseExtraArgs(launchPreview({ provider: 'claude', model })), ['claude', '--model', model]);
  }
  for (const effort of ['off', 'minimal']) {
    assert.equal(launchOptions({ effort }).effort, effort);
    assert.match(launchPreview({ provider: 'kimi-coding', effort }), new RegExp(`--thinking ${effort}$`));
  }
});

test('the auto-compact extension stays managed by the app', () => {
  for (const value of ['-e kit/pi/autoCompact.js', '--extension kit/pi/autoCompact.js', '-ekit/pi/autoCompact.js']) {
    assert.throws(() => validateExtraArgs(value), /managed by the app/);
  }
});
