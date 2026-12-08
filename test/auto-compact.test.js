const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const compactionWindow = require('../kit/core/compaction/compactionWindow');
const autoCompact = require('../kit/pi/autoCompact');

const MILLION = 1_048_576;
const PI_PACKAGE = path.join(__dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent');

test('a 1M-class model is presented with the 256k-class window while the session fits in it', () => {
  for (const tokens of [0, 120_000, 262_144, null, undefined, Number.NaN]) {
    assert.deepEqual(compactionWindow({ nativeWindow: 1_000_000, tokens }), { contextWindow: 262_144, fits: true });
    assert.deepEqual(
      compactionWindow({ nativeWindow: MILLION, tokens }),
      { contextWindow: 262_144, fits: true },
      `${tokens} tokens`,
    );
  }
});

test('a session larger than 262,144 tokens keeps its native window', () => {
  for (const tokens of [262_145, 400_000, 1_040_000]) {
    assert.deepEqual(compactionWindow({ nativeWindow: MILLION, tokens }), { contextWindow: MILLION, fits: false });
  }
});

test('models below one million and unknown capacities are not changed', () => {
  for (const nativeWindow of [999_999, 272_000, 262_144, 128_000, 0, null, undefined, Number.NaN, Infinity, '1000000']) {
    assert.equal(compactionWindow({ nativeWindow, tokens: 0 }), null);
    assert.equal(compactionWindow({ nativeWindow, tokens: 300_000 }), null);
  }
});

test('under the installed Pi default compaction settings a 262,144 window compacts past 245,760', async () => {
  const compaction = await import(pathToFileURL(path.join(PI_PACKAGE, 'dist', 'core', 'compaction', 'compaction.js')));
  const settings = compaction.DEFAULT_COMPACTION_SETTINGS;
  assert.deepEqual([settings.enabled, settings.reserveTokens], [true, 16_384]);
  const { contextWindow } = compactionWindow({ nativeWindow: MILLION, tokens: 0 });
  assert.equal(compaction.shouldCompact(245_760, contextWindow, settings), false);
  assert.equal(compaction.shouldCompact(245_761, contextWindow, settings), true);
  assert.equal(compaction.shouldCompact(1_000_000, MILLION, settings), false);
  // Pi's own settings still decide: the window is only what a 256k-class model would present.
  assert.equal(compaction.shouldCompact(500_000, contextWindow, { ...settings, enabled: false }), false);
});

test('the shared gate matches native capacities in the installed Pi model tables', () => {
  // npm may nest pi-ai under the coding agent or hoist it beside it.
  const tables = [path.join(PI_PACKAGE, 'node_modules', '@earendil-works'), path.dirname(PI_PACKAGE)]
    .map(scope => path.join(scope, 'pi-ai', 'dist', 'providers', 'data'))
    .find(directory => fs.existsSync(directory));
  assert.ok(tables, 'Pi model tables must be installed under desktop/node_modules');
  for (const provider of ['kimi-coding', 'deepseek', 'openai-codex', 'moonshotai']) {
    const models = Object.values(JSON.parse(fs.readFileSync(path.join(tables, `${provider}.json`), 'utf8')))
      .flatMap(models => Object.values(models));
    assert.ok(models.length > 0);
    for (const model of models) {
      assert.equal(compactionWindow({ nativeWindow: model.contextWindow }) !== null,
        model.contextWindow >= 1_000_000, `${provider}/${model.id}`);
    }
  }
});

function fakePi(t, { model, native = model, tokens = 0, thinking = 'low', setModel = true }) {
  const handlers = {};
  const state = { model, tokens, thinking, calls: [], logs: [] };
  t.mock.method(console, 'error', (line) => { state.logs.push(line); });
  const pi = {
    on: (event, handler) => { handlers[event] = handler; },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (level) => { state.calls.push(['setThinkingLevel', level]); state.thinking = level; },
    setModel: async (next) => {
      state.calls.push(['setModel', next]);
      if (!setModel) return false;
      state.model = next;
      state.thinking = 'saved-default';
      await handlers.model_select({ model: next, source: 'set' }, ctx);
      return true;
    },
  };
  const ctx = {
    get model() { return state.model; },
    modelRegistry: { find: (provider, id) => (native && provider === native.provider && id === native.id ? native : undefined) },
    getContextUsage: () => (state.model ? { tokens: state.tokens, contextWindow: state.model.contextWindow } : undefined),
  };
  autoCompact(pi);
  return { handlers, state, ctx };
}

test('the Pi adapter presents the 256k-class window to a Kimi 1M session and keeps its thinking level', async (t) => {
  const model = { provider: 'kimi-coding', id: 'kimi-for-coding', contextWindow: MILLION, maxTokens: 32_768 };
  const { handlers, state, ctx } = fakePi(t, { model });
  assert.deepEqual(Object.keys(handlers).sort(), ['model_select', 'session_start']);
  await handlers.session_start({ reason: 'startup' }, ctx);
  assert.deepEqual(state.calls, [
    ['setModel', { ...model, contextWindow: 262_144 }],
    ['setThinkingLevel', 'low'],
  ]);
  assert.equal(model.contextWindow, MILLION, 'the registry model is not edited');
  assert.equal(state.thinking, 'low');
  await handlers.session_start({ reason: 'resume' }, ctx);
  await handlers.model_select({ source: 'restore' }, ctx);
  assert.equal(state.calls.length, 2, 'an already adjusted session is left alone');
  assert.deepEqual(state.logs, []);
});

test('the Pi adapter uses its registry on both startup and model selection for each capacity', async (t) => {
  for (const [provider, id, contextWindow, expected] of [
    ['deepseek', 'deepseek-flash', 1_000_000, 262_144],
    ['kimi-coding', 'k3', 1_048_576, 262_144],
    ['kimi-coding', 'k3-256k', 262_144, 262_144],
    ['openai-codex', 'gpt-5.5', 272_000, 272_000],
  ]) {
    const model = { provider, id, contextWindow };
    for (const event of ['session_start', 'model_select']) {
      const { handlers, state, ctx } = fakePi(t, { model });
      await handlers[event]({}, ctx);
      assert.equal(state.model.contextWindow, expected, `${provider}/${id}: ${event}`);
      assert.equal(state.calls.length, contextWindow === expected ? 0 : 2);
      assert.equal(model.contextWindow, contextWindow, 'native registry entry stays unchanged');
    }
  }
});

test('the Pi adapter leaves a session above 262,144 tokens native and says so once', async (t) => {
  const model = { provider: 'kimi-coding', id: 'k3', contextWindow: MILLION, maxTokens: 131_072 };
  const { handlers, state, ctx } = fakePi(t, { model, tokens: 400_000 });
  await handlers.session_start({ reason: 'resume' }, ctx);
  await handlers.model_select({ source: 'restore' }, ctx);
  assert.deepEqual(state.calls, []);
  assert.equal(state.model.contextWindow, MILLION);
  assert.equal(state.logs.length, 1);
  assert.match(state.logs[0], /400000 tokens.*keeps the model's own window.*takes effect from the next session/);

  state.tokens = 0;
  await handlers.session_start({ reason: 'new' }, ctx);
  assert.equal(state.model.contextWindow, 262_144);
  assert.equal(state.logs.length, 1);

  // A session that outgrew the window while presenting it gets its own window back.
  state.tokens = 300_000;
  await handlers.session_start({ reason: 'resume' }, ctx);
  assert.equal(state.model.contextWindow, MILLION);
  assert.equal(state.logs.length, 2);
});

test('the Pi adapter leaves 256k-class models alone and reports a window it could not set', async (t) => {
  for (const model of [
    { provider: 'kimi-coding', id: 'k3-256k', contextWindow: 262_144 },
    { provider: 'kimi-coding', id: 'kimi-for-coding-highspeed', contextWindow: 262_144 },
  ]) {
    const { handlers, state, ctx } = fakePi(t, { model, tokens: 250_000 });
    await handlers.session_start({ reason: 'startup' }, ctx);
    assert.deepEqual([state.calls, state.logs], [[], []]);
  }
  const unknown = { provider: 'custom', id: 'unlisted', contextWindow: MILLION };
  const unlisted = fakePi(t, { model: unknown, native: null });
  await unlisted.handlers.session_start({ reason: 'startup' }, unlisted.ctx);
  assert.deepEqual(unlisted.state.calls, []);
  const none = fakePi(t, { model: null });
  await none.handlers.session_start({ reason: 'startup' }, none.ctx);
  assert.deepEqual(none.state.calls, []);

  const model = { provider: 'kimi-coding', id: 'k3', contextWindow: MILLION };
  const refused = fakePi(t, { model, setModel: false });
  await assert.rejects(
    refused.handlers.session_start({ reason: 'startup' }, refused.ctx),
    /Could not set the context window for kimi-coding\/k3: provider credentials are not configured/,
  );
  assert.equal(refused.state.calls.some(([name]) => name === 'setThinkingLevel'), false);
});
