'use strict';

// Isolated live probe for unknown events rendered as gray raw rows.
// Starts the real backend against a clean root with two local windows — a
// Claude runner pointed at a fake `claude` CLI and a pi runner pointed at a
// fake `pi` — each emitting one invented event type. Then feeds the persisted
// /history rows through the real renderer chain (messages.js → boardRows →
// TerminalBoard SSR; TurnTimeline for the conversation view) and restarts the
// backend once to re-read history. Not part of npm test.
//
// Usage: env -i HOME=<scratch>/home RAW_EVENT_ROOT=<scratch>/root RAW_EVENT_TREE=<worktree> \
//        PATH=<base> LANG=en_US.UTF-8 node test/unknown-event-history-live-probe.js

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const root = process.env.RAW_EVENT_ROOT;
const tree = process.env.RAW_EVENT_TREE;
if (!root || !tree) throw new Error('RAW_EVENT_ROOT and RAW_EVENT_TREE are required');

const { build } = require(path.join(tree, 'src/server'));
const { normalizeAgent } = require(path.join(tree, 'src/config'));
const desktopRequire = createRequire(path.join(tree, 'desktop/package.json'));

const token = 'raw-event-live-token';
const dataDir = path.join(root, 'data');
const workDir = path.join(root, 'workspace');
const binDir = path.join(root, 'bin');
for (const directory of [dataDir, workDir, binDir]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ token }), { mode: 0o600 });

// Fake claude CLI: init at start, one pre-session invented event WITHOUT
// session_id (outside any turn), then on each user message one invented event
// WITH session_id mid-turn plus a normal turn end.
const fakeClaude = path.join(binDir, 'fake-claude');
fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
process.stdin.resume();
let lines = '';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: 'raw-event-claude', tools: [], slash_commands: [] });
emit({ type: 'zz_probe_presession', message: 'claude unknown event before any turn', credential: 'sk-presession-secret' });
process.stdin.on('data', (chunk) => { lines += chunk; });
const drain = () => {
  while (lines.includes(String.fromCharCode(10))) {
    lines = lines.slice(lines.indexOf(String.fromCharCode(10)) + 1);
    emit({ type: 'system', subtype: 'status', status: 'requesting', session_id: 'raw-event-claude' });
    emit({ type: 'zz_probe_cli_e4f2', session_id: 'raw-event-claude', message: 'claude saw an unknown event', token: 'sk-should-not-leak' });
    emit({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 12 });
    emit({ type: 'assistant', session_id: 'raw-event-claude',
      message: { role: 'assistant', model: 'fixture', content: [{ type: 'text', text: 'hi back' }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 1,
      stop_reason: 'end_turn', terminal_reason: 'completed', session_id: 'raw-event-claude',
      result: 'hi back', total_cost_usd: 0 });
  }
};
setInterval(drain, 50);
`, { mode: 0o755 });

// Fake pi CLI: RPC mode — answer get_state, then emit the invented event and settle.
const fakePi = path.join(binDir, 'fake-pi');
fs.writeFileSync(fakePi, `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'get_state') {
    emit({ type: 'response', command: 'get_state', success: true, id: msg.id,
      data: { sessionId: 'raw-event-pi', isStreaming: false } });
  } else if (msg.type === 'prompt') {
    emit({ type: 'zz_probe_pi_8c1d', message: 'pi saw an unknown event', api_key: 'sk-should-not-leak' });
    emit({ type: 'entry_appended', entry: { kind: 'message' } });
    emit({ type: 'bash_execution_update', id: 'b1', delta: 'chunk' });
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
      content: [{ type: 'text', text: 'hi back' }], usage: {} } });
    emit({ type: 'agent_settled' });
  }
});
`, { mode: 0o755 });

const agentsFile = path.join(root, 'agents.json');
const workspaces = [{ id: 'ws', displayName: '现场工作区', workDir, sideLimit: 1 }];
const raw = [
  { id: 'claude-live', displayName: 'Claude Live', workspace: 'ws', transport: 'local',
    runner: 'claude', workDir, cliCommand: fakeClaude, permissions: 'never',
    claudeHome: path.join(root, 'claude-home'), localMcp: false, kimiCu: false },
  { id: 'pi-live', displayName: 'Pi Live', workspace: 'ws', transport: 'local',
    runner: 'pi', workDir, permissions: 'never', kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', command: [fakePi], extensions: [], args: [] } },
];
fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }, null, 2));

const config = {
  host: '127.0.0.1', port: 0,
  dbPath: path.join(dataDir, 'live.db'), archivePath: path.join(dataDir, 'archive.jsonl'),
  projectsDir: path.join(root, 'projects'),
  projectDiscoveryFile: path.join(dataDir, 'project-discovery.json'),
  tokenFile: path.join(dataDir, 'auth.json'),
  nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
  notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces,
};
const agents = raw.map((agent) => normalizeAgent(agent, workspaces));

// --- renderer chain, bundled once: real messages.js / boardRows.js /
// TerminalBoard.jsx / Conversation.jsx out of the worktree ---
const React = desktopRequire('react');
const { renderToStaticMarkup } = desktopRequire('react-dom/server');
const { buildSync } = desktopRequire('esbuild');
function bundle(entry) {
  const code = buildSync({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
    write: false, external: ['react', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
  }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports,
    require: (name) => (name === 'react' ? React : desktopRequire(name)),
  });
  return module.exports;
}
const messagesMod = bundle(path.join(tree, 'desktop/renderer/src/messages.js'));
const boardRowsMod = bundle(path.join(tree, 'desktop/renderer/src/boardRows.js'));
const historyMessages = messagesMod.historyMessages;
const boardRows = boardRowsMod.default;
const TerminalBoard = bundle(path.join(tree, 'desktop/renderer/src/TerminalBoard.jsx')).default;
const { TurnTimeline } = bundle(path.join(tree, 'desktop/renderer/src/Conversation.jsx'));

const boardProps = {
  name: 'Claude Live', agent: { runner: 'claude', workDir }, room: {},
  messages: [], value: '', onChange() {}, onSend() {},
};

let server;

async function call(method, route, body) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function waitFor(check, label) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function rawRowsInTurn(turn) {
  return (turn?.items || []).filter((item) => item.type === 'flow' && item.kind === 'raw');
}

// Feed /history rows through the real fromHistory/boardRows path — exactly
// what the terminal board does after (re)loading a window's record.
function renderBoard(rows, mobile = false) {
  const messages = historyMessages(rows, '现场');
  const terminalRows = messages.flatMap((message) => boardRows(message));
  const html = renderToStaticMarkup(React.createElement(
    TerminalBoard, { ...boardProps, messages, mobile },
  ));
  return { messages, terminalRows, html };
}

function rawRowsOfHistory(rows) {
  const texts = [];
  for (const row of rows) {
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : (row.metadata || {});
    if (meta.type === 'conversation-flow' && meta.flow?.kind === 'raw') texts.push(meta.flow.text);
    for (const item of meta.turn?.items || []) {
      if (item.type === 'flow' && item.kind === 'raw') texts.push(item.text);
    }
  }
  return texts;
}

function checkConversationTimeline(turnRows, label) {
  const message = historyMessages(turnRows, '现场').find((m) => m.turn);
  const html = renderToStaticMarkup(React.createElement(
    TurnTimeline, { turn: message.turn, phase: message.phase, collapseProcess: true },
  ));
  if (/zz_probe/.test(html)) throw new Error(`${label}: raw row leaked into the conversation view`);
  // a raw-only group would render as an empty disclosure; mixed groups still
  // draw their visible items.
  if (/<div class="turn-process-items"><\/div>/.test(html)) {
    throw new Error(`${label}: empty process disclosure left by raw items`);
  }
  return html;
}

async function main() {
  server = http.createServer(build({ config, agents, roster: raw, agentsFile }).app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const health = await call('GET', '/healthz');
  console.log('health:', health.status);

  // --- Claude window ---
  const chat1 = await call('POST', '/api/agent/claude-live/chat', { message: 'hi' });
  if (chat1.status !== 200) throw new Error(`claude chat failed: ${JSON.stringify(chat1)}`);
  await waitFor(async () => {
    const h = await call('GET', '/api/agent/claude-live/history?limit=50');
    return rawRowsOfHistory(h.body?.messages || []).some((t) => /zz_probe_cli_e4f2/.test(t));
  }, 'claude raw row persisted');
  const hist1 = (await call('GET', '/api/agent/claude-live/history?limit=50')).body.messages;
  const rawTexts = rawRowsOfHistory(hist1);
  if (!rawTexts.some((t) => /zz_probe_presession/.test(t))) {
    throw new Error(`pre-session unknown event missing from history: ${JSON.stringify(rawTexts)}`);
  }
  const probeRow = rawTexts.find((t) => /zz_probe_cli_e4f2/.test(t));
  if (/sk-should-not-leak|sk-presession-secret/.test(rawTexts.join('\n'))) {
    throw new Error('secret leaked into a raw row');
  }
  if (rawTexts.some((t) => /thinking_tokens/.test(t) || /status.*requesting/.test(t))) {
    throw new Error('a silent-list event leaked into history');
  }
  console.log('claude raw rows:', JSON.stringify(rawTexts));

  // render the terminal board from history (real components)
  const board = renderBoard(hist1);
  const terminalRaw = board.terminalRows.filter((r) => r.kind === 'raw');
  if (!terminalRaw.some((r) => /zz_probe_cli_e4f2/.test(r.text))) {
    throw new Error('terminal board lost the turn raw row');
  }
  if (!terminalRaw.some((r) => /zz_probe_presession/.test(r.text))) {
    throw new Error('terminal board lost the pre-session raw row');
  }
  // the drawn row carries the raw marker (°) the contract asks for
  if (!/°\s*<[^>]*>[^<]*zz_probe_cli_e4f2|°[^<]*zz_probe_cli_e4f2/.test(board.html)
      && !new RegExp('°.{0,60}zz_probe_cli_e4f2').test(board.html)) {
    throw new Error('desktop terminal HTML does not mark the raw row with °');
  }
  for (const row of terminalRaw) {
    if (row.text !== row.text.trim()) throw new Error('raw row text has stray whitespace');
  }
  console.log('terminal raw rows:', JSON.stringify(terminalRaw.map((r) => r.text)));

  // conversation view: no raw row, no empty disclosure
  checkConversationTimeline(hist1, 'claude');

  // --- pi window ---
  const chat2 = await call('POST', '/api/agent/pi-live/chat', { message: 'hi' });
  if (chat2.status !== 200) throw new Error(`pi chat failed: ${JSON.stringify(chat2)}`);
  await waitFor(async () => {
    const h = await call('GET', '/api/agent/pi-live/history?limit=50');
    return rawRowsOfHistory(h.body?.messages || []).some((t) => /zz_probe_pi_8c1d/.test(t));
  }, 'pi raw row persisted');
  const hist2 = (await call('GET', '/api/agent/pi-live/history?limit=50')).body.messages;
  const piRaws = rawRowsOfHistory(hist2);
  const piProbe = piRaws.find((r) => /zz_probe_pi_8c1d/.test(r));
  if (!piProbe) throw new Error(`pi raw row missing zz_probe_pi_8c1d: ${JSON.stringify(piRaws)}`);
  if (/sk-should-not-leak/.test(piProbe)) throw new Error('secret leaked into the raw row');
  if (piRaws.some((r) => /entry_appended|bash_execution_update/.test(r))) {
    throw new Error('a silent-list event leaked into the board');
  }
  console.log('pi raw rows:', JSON.stringify(piRaws));
  const piBoard = renderBoard(hist2);
  if (!piBoard.terminalRows.some((r) => r.kind === 'raw' && /zz_probe_pi_8c1d/.test(r.text))) {
    throw new Error('terminal board lost the pi raw row');
  }
  checkConversationTimeline(hist2, 'pi');

  // --- Restart the backend, re-read history, same rows same order ---
  const orderBefore = rawRowsOfHistory(hist1);
  await new Promise((resolve) => server.close(resolve));
  server = http.createServer(build({ config, agents, roster: raw, agentsFile }).app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const histAfter = (await call('GET', '/api/agent/claude-live/history?limit=50')).body.messages;
  const orderAfter = rawRowsOfHistory(histAfter);
  if (JSON.stringify(orderBefore) !== JSON.stringify(orderAfter)) {
    throw new Error(`history raw rows changed across restart:\n${JSON.stringify(orderBefore)}\n${JSON.stringify(orderAfter)}`);
  }
  const boardAfter = renderBoard(histAfter);
  if (!boardAfter.terminalRows.some((r) => r.kind === 'raw' && /zz_probe_cli_e4f2/.test(r.text))) {
    throw new Error('terminal board lost raw rows after backend restart');
  }
  console.log('post-restart raw rows:', JSON.stringify(orderAfter));

  // mobile terminal uses the same TerminalBoard
  const mobileHtml = renderToStaticMarkup(React.createElement(
    TerminalBoard, { ...boardProps, messages: boardAfter.messages, mobile: true },
  ));
  if (!/zz_probe_cli_e4f2/.test(mobileHtml)) {
    throw new Error('mobile board did not draw the raw row');
  }
  if (!/zz_probe_presession/.test(mobileHtml)) {
    throw new Error('mobile board lost the pre-session raw row');
  }
  if (!new RegExp('°.{0,60}zz_probe_cli_e4f2').test(mobileHtml)) {
    throw new Error('mobile terminal HTML does not mark the raw row with °');
  }
  console.log('LIVE-OK');
  server.close();
  process.exit(0);
}

main().catch((error) => { console.error('LIVE-FAIL', error); server?.close(); process.exit(1); });
