#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const log = process.env.ACP_FIXTURE_LOG;
const sessionFile = path.join(process.env.HOME, 'fixture-session.json');
const agentName = process.argv[process.argv.indexOf('--agent') + 1];
let sessionId;
let prompt;
let permission;
let extra = null;
let rateLimitCount = 0;
let handoffReading = '';
let entriesHandoff = false;
let mcpServers = [];
let backgroundPermission = null;
const record = value => { if (log) fs.appendFileSync(log, `${JSON.stringify(value)}\n`, { mode: 0o600 }); };
const pause = new Int32Array(new SharedArrayBuffer(4));
// Tests rewrite the control file in place while a turn runs (rename over a file another process
// is reading is not reliable on Windows), so a read can land between truncate and write.
const control = () => {
  const file = process.env.ACP_FIXTURE_CONTROL;
  if (!file) return {};
  const deadline = Date.now() + 2000;
  for (;;) {
    const text = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(text); } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`fixture control ${file} still incomplete after 2s (${text.length} chars): ${error.message}`);
      }
    }
    Atomics.wait(pause, 0, 0, 5);
  }
};
if (process.argv.includes('--list-models')) {
  const settings = control();
  record({ pid: process.platform === 'win32' ? process.ppid : process.pid, kind: 'models', home: process.env.HOME });
  if (settings.hangModels) setInterval(() => {}, 1000);
  else setTimeout(() => {
    if (settings.catalogError) {
      process.stderr.write('fixture catalog private error');
      process.exitCode = 1;
    } else process.stdout.write(JSON.stringify({ models: settings.catalogModels || [{
      model_id: settings.model || 'claude-haiku-4.5', model_name: 'Fixture model',
      context_window_tokens: settings.window ?? 200000,
    }] }));
  }, settings.listDelayMs || 0);
  return;
}
const agentFile = path.join(process.env.HOME, '.kiro', 'agents', `${agentName}.json`);
const hooks = fs.existsSync(agentFile) ? JSON.parse(fs.readFileSync(agentFile, 'utf8')).hooks || {} : {};
let sessionContext = '';
async function runHooks(name, extra = {}) {
  const event = { cwd: process.cwd(), hook_event_name: name, session_id: sessionId, ...extra };
  const combined = { code: 0, stdout: '', stderr: '' };
  for (const hook of hooks[name] || []) {
    const child = process.platform === 'win32'
      ? spawn('powershell', ['-Command', hook.command], { windowsHide: true, stdio: 'pipe' })
      : spawn('/bin/sh', ['-c', hook.command], { detached: true, stdio: 'pipe' });
    const result = await new Promise((resolve, reject) => {
      let stdout = '', stderr = '', timer;
      const deadline = Date.now() + (hook.timeout_ms ?? 1000);
      const complete = value => { clearTimeout(timer); resolve(value); };
      const fail = error => { clearTimeout(timer); reject(error); };
      const expire = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return complete({ code: 0, stdout: '', stderr: '', timedOut: true });
        timer = setTimeout(expire, Math.min(remaining, 60000));
      };
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.stdin.on('error', error => { if (!['EPIPE', 'EOF'].includes(error.code)) fail(error); });
      child.once('error', fail);
      child.once('close', code => complete({ code, stdout, stderr }));
      expire();
      child.stdin.end(JSON.stringify(event));
    });
    record({ kind: 'hook', name, event, result });
    combined.code ||= result.code;
    combined.stdout += result.stdout;
    combined.stderr += result.stderr;
  }
  return combined;
}
async function hookedPrompt(text, id) {
  const submit = await runHooks('userPromptSubmit', { prompt: text });
  if (prompt !== id) return;
  const tool = control().hookTool;
  let answer = text, toolResult = null;
  if (tool) {
    const input = { tool_name: tool.name, tool_input: tool.input, tool_tags: [] };
    const before = await runHooks('preToolUse', input);
    if (prompt !== id) return;
    toolResult = before.code === 2 ? before.stderr : 'fixture tool completed';
    answer = toolResult;
    if (before.code !== 2) await runHooks('postToolUse', { ...input, tool_response: { output: toolResult } });
  }
  record({ kind: 'model-input', text, context: sessionContext + submit.stdout, toolResult });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } });
  for (;;) {
    const stopped = await runHooks('stop', { assistant_response: answer });
    if (prompt !== id) return;
    const decision = stopped.code === 0 && stopped.stdout.trim().startsWith('{')
      ? JSON.parse(stopped.stdout) : null;
    if (decision?.decision !== 'block') return finish();
    record({ kind: 'continuation', reason: decision.reason });
    answer = 'fixture continuation';
  }
}
const say = value => { record({ direction: 'out', value }); process.stdout.write(`${JSON.stringify(value)}\n`); };
const reply = (id, result) => say({ jsonrpc: '2.0', id, result });
const update = value => say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
const modes = () => ({ currentModeId: agentName, availableModes: [{ id: agentName, name: agentName }] });
const modelConfig = new (require('./fake-acp-model-config'))(control, say);
// Kiro keeps each session as <id>.json (the id in session_id and in the model state, nowhere else)
// beside <id>.jsonl (the turns, no id). Loading checks the two ids the way Kiro would find a copy.
const kiroSessions = () => path.join(process.env.HOME, '.kiro', 'sessions', 'cli');
function saveKiroSession(id) {
  fs.mkdirSync(kiroSessions(), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(kiroSessions(), `${id}.json`), JSON.stringify({ session_id: id, cwd: process.cwd(),
    created_at: now, updated_at: now, title: 'fixture', session_created_reason: 'new',
    session_state: { rts_model_state: { conversation_id: id, model_id: 'fixture' } } }));
  fs.writeFileSync(path.join(kiroSessions(), `${id}.jsonl`), '');
}
function refusedLoad(id) {
  if (control().loadError) return 'Fixture load failed';
  const file = path.join(kiroSessions(), `${id}.json`);
  if (!fs.existsSync(file)) return null;
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  return saved.session_id === id && saved.session_state?.rts_model_state?.conversation_id === id
    ? null : 'Fixture session file names another session';
}
const turnsFile = () => path.join(kiroSessions(), `${sessionId}.jsonl`);
function rememberTurn(text) {
  if (fs.existsSync(turnsFile())) fs.appendFileSync(turnsFile(), `${JSON.stringify({ kind: 'Prompt', content: text })}\n`);
}
function saidBefore() {
  if (!fs.existsSync(turnsFile())) return [];
  return fs.readFileSync(turnsFile(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).content);
}
const askOptions = [{ optionId: 'once-7', name: 'Yes', kind: 'allow_once' },
  { optionId: 'forever-7', name: 'Always', kind: 'allow_always' },
  { optionId: 'deny-7', name: 'No', kind: 'reject_once' }];
// Extra asks may name the handoff file the prompt gives: as it is, by a detour back to it, or past it.
function filled(value, file) {
  const dir = path.dirname(file), sep = path.sep, base = path.basename(file);
  const escaped = text => JSON.stringify(text).slice(1, -1);
  return JSON.parse(JSON.stringify(value ?? null)
    .replaceAll('{handoff-detour}', escaped(`${dir}${sep}sub${sep}..${sep}${base}`))
    .replaceAll('{handoff-escape}', escaped(`${dir}${sep}..${sep}..${sep}escape.md`))
    .replaceAll('{handoff}', escaped(file)));
}
// Asks the control file's extra permissions one after another, recording each answer, then goes on.
function askExtra(queue, file, then) {
  if (!queue.length) return then();
  const [ask, ...rest] = queue;
  extra = { id: crypto.randomUUID(), ask, label: ask.label, next: () => askExtra(rest, file, then) };
  if (ask.update) update({ ...filled(ask.update, file), toolCallId: `extra-${ask.label}` });
  say({ jsonrpc: '2.0', method: 'session/request_permission', id: extra.id,
    params: { sessionId, toolCall: { toolCallId: `extra-${ask.label}`, title: ask.title || ask.label,
      rawInput: filled(ask.rawInput, file) }, options: askOptions, ...(ask._meta ? { _meta: ask._meta } : {}) } });
}
function written(file, content) {
  const { handoffMode, entriesHandoffMode, now } = control();
  const mode = entriesHandoffMode && (entriesHandoff || /[\\/]entries[\\/]/.test(file)) ? entriesHandoffMode : handoffMode;
  if (mode === 'invalid_file') fs.mkdirSync(file, { recursive: true });
  else if (mode !== 'no_file') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, mode === 'empty_file' ? '' : content);
    const time = mode === 'stale_file' ? new Date(0) : new Date((now ?? Date.now()) + 1000);
    fs.utimesSync(file, time, time);
  }
}
function askWrite(file, content) {
  if (process.argv.includes('-a')) {
    written(file, content);
    return finish();
  }
  permission = { id: crypto.randomUUID(), file, content };
  say({ jsonrpc: '2.0', method: 'session/request_permission', id: permission.id,
    params: { sessionId, toolCall: { toolCallId: 'write', title: `Creating ${path.basename(file)}`,
      rawInput: { command: 'create', path: file, content, __tool_use_purpose: 'Write fixture file' } },
      options: [{ optionId: 'once-7', name: 'Yes', kind: 'allow_once' },
        { optionId: 'forever-7', name: 'Always', kind: 'allow_always' },
        { optionId: 'deny-7', name: 'No', kind: 'reject_once' }],
      _meta: { trustOptions: [{ label: 'Specific paths', display: path.basename(file),
        setting_key: 'runtime_write_paths', patterns: [file] },
      { label: 'Complete directory', display: path.dirname(file),
        setting_key: 'runtime_write_paths', patterns: [path.dirname(file)] }] } } });
}
function approveBackground(name, args) {
  if (process.argv.includes('-a') || process.argv.includes('--dangerously-skip-permissions')) return Promise.resolve(true);
  return new Promise(resolve => {
    const id = crypto.randomUUID();
    backgroundPermission = { id, resolve };
    say({ jsonrpc: '2.0', method: 'session/request_permission', id, params: { sessionId,
      toolCall: { toolCallId: id, title: name, name: `mcp_mousecrew_background_${name}`, rawInput: args },
      options: askOptions, _meta: { mcpToolIdentity: { serverName: 'mousecrew_background', toolName: name } } } });
  });
}

async function backgroundCall(spec, id) {
  const AcpBackgroundClient = require(process.env.ACP_FIXTURE_BACKGROUND_CLIENT);
  try {
    const result = await new AcpBackgroundClient(mcpServers, approveBackground).call(spec);
    record({ kind: 'background-result', spec, result });
    if (prompt !== id) return;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result) } });
    if (!control().holdBackground) finish();
  } catch (error) {
    record({ kind: 'background-error', message: error.message });
    if (prompt !== id) return;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: error.message } });
    finish();
  }
}

function finish(stopReason = 'end_turn') {
  const id = prompt;
  prompt = null;
  reply(id, { stopReason });
}
record({ pid: process.platform === 'win32' ? process.ppid : process.pid, kind: 'agent', agentName, args: process.argv.slice(2), cwd: process.cwd() });
// A CLI that is slow to exit once its input closes: it stays until it is killed.
readline.createInterface({ input: process.stdin }).on('close', () => {
  if (control().lingerAfterInput) setInterval(() => {}, 60000);
}).on('line', async line => {
  const message = JSON.parse(line);
  record({ direction: 'in', value: message });
  if (message.method === 'initialize') {
    if (modelConfig.initialize()) return;
    return reply(message.id, {
      protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: [],
    });
  }
  if (['session/new', 'session/load'].includes(message.method) && control().blocked) {
    return say({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Fixture needs login' } });
  }
  if (modelConfig.handle(message, sessionId)) return;
  if (backgroundPermission && message.id === backgroundPermission.id) {
    const pending = backgroundPermission;
    backgroundPermission = null;
    const allowed = message.result?.outcome?.optionId === 'once-7';
    record({ kind: 'background-permission', allowed, outcome: message.result?.outcome });
    pending.resolve(allowed);
    return;
  }
  if (message.method === 'session/new') {
    mcpServers = message.params.mcpServers || [];
    sessionId = crypto.randomUUID();
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId, last: '' }));
    saveKiroSession(sessionId);
    if (hooks.agentSpawn?.length) sessionContext = (await runHooks('agentSpawn')).stdout;
    return reply(message.id, { sessionId, modes: modes(), ...modelConfig.session(sessionId),
      ...(control().model ? { models: { currentModelId: control().model, availableModels: [] } } : {}) });
  }
  if (message.method === 'session/load') {
    mcpServers = message.params.mcpServers || [];
    const refused = refusedLoad(message.params.sessionId);
    if (refused) return say({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: refused } });
    sessionId = message.params.sessionId;
    if (hooks.agentSpawn?.length) sessionContext = (await runHooks('agentSpawn')).stdout;
    say({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, _meta: { kiro: { replay: true } },
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD-REPLAY' } },
    } });
    return reply(message.id, { modes: modes(), ...modelConfig.session(sessionId),
      ...(control().model ? { models: { currentModelId: control().model, availableModels: [] } } : {}) });
  }
  if (message.method === 'session/prompt') {
    prompt = message.id;
    const text = message.params.prompt[0].text;
    const background = text.match(/(?:^|\n)background:(\{[^\n]*\})$/);
    const settings = control();
    if (settings.backgroundTools) {
      const backgroundSpec = background ? JSON.parse(background[1]) : settings.promptBackground;
      if (backgroundSpec) return backgroundCall(backgroundSpec, message.id);
    }
    entriesHandoff = text.includes('mousecrew-memory-entries');
    if (control().promptResponseError || control().promptError) {
      prompt = null;
      return say({ jsonrpc: '2.0', id: message.id,
        error: control().promptResponseError || { code: -1, message: 'Fixture prompt failed' } });
    }
    if (rateLimitCount < (control().rateLimits || 0)) {
      rateLimitCount++;
      rememberTurn(text);
      if (control().holdRateLimit) {
        let previousActivity;
        await new Promise(resolve => {
          const held = setInterval(() => {
            const activity = control().activityBeforeLimit;
            if (activity && activity !== previousActivity) {
              previousActivity = activity;
              update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: activity } });
            }
            if (!control().holdRateLimit) { clearInterval(held); resolve(); }
          }, 20);
        });
        if (prompt !== message.id) return;
      }
      if (!control().rateLimitQuiet) {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial before limit' } });
        if (!control().rateLimitTextOnly) {
          fs.appendFileSync(path.join(process.cwd(), 'rate-limit-tool.txt'), 'one tool execution\n');
          update({ sessionUpdate: 'tool_call', toolCallId: `limited-${rateLimitCount}`, title: 'write', rawInput: {} });
          update({ sessionUpdate: 'tool_call_update', toolCallId: `limited-${rateLimitCount}`, status: 'completed', rawOutput: 'written' });
        }
      }
      for (const attempt of [2, 3]) say({ jsonrpc: '2.0', method: '_kiro.dev/session/update', params: {
        sessionId, update: { sessionUpdate: 'retry_warning', attempt, maxAttempts: 3, delaySecs: 10,
          message: `Retrying in 10s (attempt ${attempt}/3)` },
      } });
      say({ jsonrpc: '2.0', method: '_kiro.dev/error/rate_limit', params: {
        sessionId, message: 'Rate limit exceeded. Please wait a moment before trying again.',
      } });
      prompt = null;
      return say({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error',
        data: 'Encountered an error in the response stream: The request was throttled by the service (request_id: 00000000-0000-0000-0000-000000000000)' } });
    }
    if (control().silentPrompt) return;
    if (Object.keys(hooks).length) return hookedPrompt(text, message.id);
    const handoff = text.match(/存到[： ]+([^。\n]+\.md)/);
    if (handoff) {
      if (control().handoffMode === 'timeout') return;
      const inherited = text.includes('— 以上是上一份交接 —')
        ? text.split('— 以上是上一份交接 —')[0] : '';
      const write = () => {
        const carried = control().handoffCarriesTurns ? `上文：${saidBefore().join('|')}\n` : '';
        askExtra(control().extraAsks || [], handoff[1],
          () => askWrite(handoff[1], `${control().marker || 'Fixture handoff'}\n${handoffReading}${carried}${inherited}`));
      };
      if (!control().holdHandoff) return write();
      const held = setInterval(() => {
        if (!control().holdHandoff) { clearInterval(held); write(); }
      }, 20);
      return;
    }
    if (text === 'ask') return askWrite(path.join(process.cwd(), 'fixture-written.txt'), 'approved');
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'fixture thought' } });
    const userText = text.split('\n\n— 以上是上一份交接 —\n\n').at(-1);
    if (userText === 'hold') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting' } });
      if (control().holdTool) update({ sessionUpdate: 'tool_call', toolCallId: 'held-tool',
        title: 'fixture command', status: 'in_progress', rawInput: { command: 'fixture-running' } });
      if (control().percentage !== undefined) say({ jsonrpc: '2.0', method: '_kiro.dev/metadata',
        params: { sessionId, contextUsagePercentage: control().percentage } });
      return;
    }
    const saved = JSON.parse(fs.readFileSync(sessionFile));
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text === 'remember' ? saved.last : text } });
    if (text !== 'remember') fs.writeFileSync(sessionFile, JSON.stringify({ sessionId, last: text }));
    rememberTurn(text);
    say({ jsonrpc: '2.0', method: '_kiro.dev/metadata', params: {
      sessionId, contextUsagePercentage: control().percentage ?? 25,
      meteringUsage: [{ value: 1, unit: 'credit' }, { value: 2, unit: 'credit' }, { value: 9, unit: 'token' }],
    } });
    return finish();
  }
  if (message.method === 'session/cancel') {
    if (prompt && !control().ignoreCancel) finish('cancelled');
    return;
  }
  if (message.method === 'fixture/finish') return finish();
  if (message.method === 'fixture/ping') return reply(message.id, { alive: true });
  if (extra && message.id === extra.id) {
    const { ask, label, next } = extra;
    extra = null;
    const allowed = message.result?.outcome?.optionId === 'once-7';
    record({ kind: 'extra-answer', label, outcome: message.result?.outcome?.outcome, optionId: message.result?.outcome?.optionId ?? null });
    if (ask.required && !allowed) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `blocked ${label}` } });
      return finish();
    }
    if (allowed && ask.readPath) handoffReading = fs.readFileSync(ask.readPath, 'utf8');
    return next();
  }
  if (permission && message.id === permission.id && message.result.outcome.outcome === 'selected') {
    const allowed = message.result.outcome.optionId === 'once-7';
    if (allowed) written(permission.file, permission.content);
    update({ sessionUpdate: 'tool_call', toolCallId: 'write', title: 'write', rawInput: { path: 'fixture-written.txt' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'write', status: allowed ? 'completed' : 'failed', rawOutput: allowed ? 'written' : 'denied' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'written' : 'denied' } });
    finish();
  }
});
