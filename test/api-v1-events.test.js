'use strict';

// 守 api-v1-events.tsv 这张表：/api/v1/agents/events 上承诺不改的事件，代码和表对不上就红。
// 事件走真路：真 runner 翻译命令行那头的原始事件 → 真 AgentRuntime 收信号 → 真路由广播 → 真 SSE，
// 所以 pi 工具 update 段一旦跟 start/end 不一致，这里就在 update 那一格红。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bootV1, pair, openFeed, installSpawn, windows: makeWindows, feed } = require('./api-v1-fixture.cjs');
const { EVENTS_FILE, loadTable } = require('./api-v1-events-table.js');

const tick = () => new Promise(resolve => setImmediate(resolve));

const TABLE = loadTable(EVENTS_FILE);
const rowFor = (type, phase) => TABLE.find(row => row.type === type && row.phase === (phase || '-'));
const keyOf = row => (row.phase === '-' ? row.type : `${row.type}/${row.phase}`);
const eventKey = event => (event.phase ? `${event.type}/${event.phase}` : event.type);
const covered = new Set();
const windows = t => makeWindows(t, ['claude-win', 'pi-win', 'claude-err', 'pi-err']);

function typeMatches(value, type) {
  switch (type) {
    case 'any': return true;
    case 'null': return value === null;
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    default: return false;
  }
}

// 一条事件对一行表：phase 在表里的取值内、必有字段在且类型对、可选字段在时类型对。
function conformOne(event, label) {
  const row = rowFor(event.type, event.phase);
  assert.ok(row, `${label}: 表里没有 ${eventKey(event)}（表外的一律可能变，不该出现在承诺事件里）`);
  for (const { name, type } of row.required) {
    assert.ok(Object.hasOwn(event, name), `${label}: 第 ${row.row} 行 ${eventKey(event)} 缺必有字段 ${name}`);
    assert.ok(typeMatches(event[name], type), `${label}: 第 ${row.row} 行 ${eventKey(event)}.${name} 应是 ${type}，实际是 ${typeof event[name]}`);
  }
  for (const { name, type } of row.optional) {
    if (Object.hasOwn(event, name) && event[name] !== undefined) {
      assert.ok(typeMatches(event[name], type), `${label}: 第 ${row.row} 行 ${eventKey(event)}.${name} 可选字段类型应是 ${type}，实际是 ${typeof event[name]}`);
    }
  }
}

function nextFrame(feed, label, ms = 5000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`等不到 ${label} 的下一帧（${ms}ms）`)), ms);
  });
  return Promise.race([feed.next(), timeout]).finally(() => clearTimeout(timer));
}

// 只记表里有的 type/phase：表外的一律可能变，不拿来对表，但见过一次就算这一行真发出来过。
function record(frames, frame, accepted) {
  const key = eventKey(frame);
  if (!rowFor(frame.type, frame.phase)) return;
  covered.add(key);
  accepted.push(frame);
}

// 起一轮真 turn（假进程），返回 runtime 和还没结的那一轮。
function beginWindow(h, id, spawned) {
  const rt = h.ctx.manager.runtime(id);
  const pending = rt.send('跑一轮', { source: 'dm', caller: 'dm' });
  pending.catch(() => {});
  const proc = spawned.at(-1);
  assert.ok(proc, `${id} 没起进程`);
  return { rt, proc, pending };
}

test('v1 实时流承诺表：Claude 与 pi 两种窗口真跑一轮，事件逐条对表', { timeout: 60000 }, async t => {
  const h = await bootV1(t, windows(t));
  const spawned = installSpawn(h);
  const { token } = await pair(h);
  const feedStream = await openFeed(t, h.base, '/api/v1/agents/events', token);
  t.after(() => feedStream.cancel());

  // ── Claude 窗口一轮：思考 → 正文 → 调工具 → 等确认 → 点允许 → 工具完 → 回完 ──
  const claude = beginWindow(h, 'claude-win', spawned);
  feed(claude.rt, { type: 'system', subtype: 'init', session_id: 'claude-session' });
  assert.equal(claude.rt.state, 'busy', 'Claude 窗口 ready 以后这一轮就开始了');
  feed(claude.rt, { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } });
  feed(claude.rt, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想想' } } });
  feed(claude.rt, { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  feed(claude.rt, { type: 'assistant', message: { content: [{ type: 'text', text: '先说一句' }] } });
  feed(claude.rt, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'claude-tool', name: 'Bash', input: { command: 'echo hi' } }] } });
  feed(claude.rt, {
    type: 'control_request', request_id: 'claude-req',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run shell command', input: { command: 'echo hi' } },
  });
  const claudeAllowed = await h.call('POST', '/api/agent/claude-win/approval/claude-req', { decision: 'allow' });
  assert.equal(claudeAllowed.status, 200, '点允许走真批准入口');
  feed(claude.rt, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'claude-tool', content: 'done' }] } });
  feed(claude.rt, { type: 'result', subtype: 'success', result: '做完了', session_id: 'claude-session', total_cost_usd: 0 });
  await claude.pending;

  // ── pi 窗口一轮：多一段工具进行中（update） ──
  const pi = beginWindow(h, 'pi-win', spawned);
  feed(pi.rt, { type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-session' } });
  for (const update of [
    { type: 'thinking_start', contentIndex: 0 },
    { type: 'thinking_delta', contentIndex: 0, delta: '想' },
    { type: 'thinking_end', contentIndex: 0 },
    { type: 'text_delta', delta: '说着' },
  ]) feed(pi.rt, { type: 'message_update', assistantMessageEvent: update });
  feed(pi.rt, { type: 'tool_execution_start', toolName: 'mcp__srv', toolCallId: 'pi-tool', args: { tool: 'thing' } });
  feed(pi.rt, {
    type: 'extension_ui_request', method: 'confirm', id: 'pi-req',
    title: JSON.stringify({ type: 'mousecrew_approval', tool: 'Bash', title: 'Run shell command', input: '{"command":"echo hi"}', source: 'builtin' }),
  });
  const piAllowed = await h.call('POST', '/api/agent/pi-win/approval/pi-req', { decision: 'allow' });
  assert.equal(piAllowed.status, 200, '点允许走真批准入口');
  feed(pi.rt, {
    type: 'tool_execution_update', toolName: 'mcp__srv', toolCallId: 'pi-tool',
    partialResult: { content: [{ type: 'text', text: 'x'.repeat(3000) }] },
  });
  feed(pi.rt, { type: 'tool_execution_end', toolName: 'mcp__srv', toolCallId: 'pi-tool', result: { content: [{ type: 'text', text: 'ok' }] } });
  // MCP 代理调用：args 只带 tool，规范名只有 end 的 canonicalTool 拿得到 ⇒ start/update 短名、end 长名
  feed(pi.rt, { type: 'tool_execution_start', toolName: 'mcp', toolCallId: 'pi-mcp', args: { tool: 'order_show' } });
  feed(pi.rt, { type: 'tool_execution_update', toolName: 'mcp', toolCallId: 'pi-mcp', partialResult: { content: [{ type: 'text', text: '进行中' }] } });
  feed(pi.rt, {
    type: 'tool_execution_end', toolName: 'mcp', toolCallId: 'pi-mcp',
    result: { content: [{ type: 'text', text: 'ok' }], details: { canonicalTool: 'mousecrew_crew_order_show' } },
  });
  feed(pi.rt, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'pi 也说完了' }], stopReason: 'stop' } });
  feed(pi.rt, { type: 'agent_settled' });
  await pi.pending;

  const seen = new Map();
  const accepted = [];
  const need = {
    'claude-win': ['state', 'chunk', 'thinking/start', 'thinking/delta', 'thinking/end', 'tool/start', 'approval', 'approval:resolved', 'tool/end', 'reply'],
    'pi-win': ['state', 'chunk', 'thinking/start', 'thinking/delta', 'thinking/end', 'tool/start', 'tool/update', 'tool/end', 'approval', 'approval:resolved', 'reply'],
  };
  for (let count = 0; count < 120; count += 1) {
    let frame;
    try { frame = await nextFrame(feedStream, '两个窗口的事件'); } catch { break; }
    if (!need[frame.windowId]) continue;
    if (!seen.has(frame.windowId)) seen.set(frame.windowId, []);
    seen.get(frame.windowId).push(eventKey(frame));
    record(feedStream, frame, accepted);
    if (Object.entries(need).every(([id, keys]) => keys.every(key => (seen.get(id) || []).includes(key)))) break;
  }
  for (const [id, keys] of Object.entries(need)) {
    const got = seen.get(id) || [];
    assert.deepEqual(keys.filter(key => !got.includes(key)), [], `${id} 没收到这些承诺事件`);
  }

  // MCP 代理那三段跟第一条工具同一个 type/phase，上面的循环可能先收齐就停了；这里补读到它的 end。
  for (let count = 0; count < 40; count += 1) {
    if (accepted.some(event => event.windowId === 'pi-win' && event.id === 'pi-mcp' && event.phase === 'end')) break;
    let frame;
    try { frame = await nextFrame(feedStream, 'MCP 代理工具的 end'); } catch { break; }
    record(feedStream, frame, accepted);
  }

  for (const event of accepted) conformOne(event, `${event.windowId} ${eventKey(event)}`);

  // 两种窗口同一行，表里列到的必有字段集合要一样
  for (const key of seen.get('claude-win')) {
    if (!(seen.get('pi-win') || []).includes(key)) continue;
    const [type, phase] = key.split('/');
    const row = rowFor(type, phase);
    const requiredIn = id => [...new Set((accepted
      .filter(event => event.windowId === id && eventKey(event) === key)
      .flatMap(event => row.required.map(field => field.name).filter(name => Object.hasOwn(event, name)))))].sort();
    assert.deepEqual(requiredIn('claude-win'), requiredIn('pi-win'), `${key} 两种窗口的必有字段集合不一致`);
  }

  // pi 工具 update 段：name 是同一显示名、output 截到 2000（这条在 main 上会红在 update 那格）
  const piStart = accepted.find(event => event.windowId === 'pi-win' && event.type === 'tool' && event.phase === 'start');
  const piUpdate = accepted.find(event => event.windowId === 'pi-win' && event.type === 'tool' && event.phase === 'update');
  assert.equal(piUpdate.name, piStart.name, 'pi 工具 update 的 name 要跟 start 同一个显示名');
  assert.ok(piUpdate.output.length > 2000 && piUpdate.output.endsWith('…(truncated)'), 'pi 工具 update 的 output 截到 2000');

  // MCP 代理调用 start / update 短名，end 拿到规范长名，以 end 为准
  const pick = phase => accepted.find(event => event.windowId === 'pi-win' && event.id === 'pi-mcp' && event.phase === phase);
  assert.equal(pick('start').name, 'order_show', 'MCP 代理 start 的 name 是 args 里的 tool');
  assert.equal(pick('update').name, 'order_show', 'MCP 代理 update 的 name 跟 start 相同');
  assert.equal(pick('end').name, 'mousecrew_crew_order_show', 'MCP 代理 end 用 canonicalTool 的规范名');

  // 表里写着「Claude 没有 update 段」的，Claude 就不能有
  const claudeUpdate = accepted.some(event => event.windowId === 'claude-win' && event.type === 'tool' && event.phase === 'update');
  assert.equal(claudeUpdate, false, '表里写了 Claude 没有 tool update 段');
});

test('断线 × 窗口正在等确认：带 server+since 重连补全，since 早于缓冲先收 stale', { timeout: 60000 }, async t => {
  const h = await bootV1(t, windows(t));
  const spawned = installSpawn(h);
  const { token } = await pair(h);

  const accepted = [];

  // 窗口正在跑一轮（已调工具、马上要等确认）；重置连接会先补它的当前轮快照（turn）
  const pi = beginWindow(h, 'pi-win', spawned);
  feed(pi.rt, { type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-session' } });
  feed(pi.rt, { type: 'tool_execution_start', toolName: 'Bash', toolCallId: 'pi-tool', args: { command: 'echo hi' } });

  const first = await openFeed(t, h.base, '/api/v1/agents/events', token);
  t.after(() => first.cancel());
  const hello = await first.next();
  assert.equal(hello.type, 'hello');
  assert.equal(hello.reset, true, '不带 server/since 连上是整份重置');
  const server = hello.server;

  feed(pi.rt, {
    type: 'extension_ui_request', method: 'confirm', id: 'wait-req',
    title: JSON.stringify({ type: 'mousecrew_approval', tool: 'Bash', title: 'Run shell command', input: '{"command":"echo hi"}', source: 'builtin' }),
  });

  let approvalSeq = null;
  let turn = null;
  for (let count = 0; count < 40 && (approvalSeq === null || turn === null); count += 1) {
    const frame = await nextFrame(first, 'turn 与 approval');
    if (frame.type === 'turn' && frame.windowId === 'pi-win') turn = frame;
    if (frame.type === 'approval' && frame.windowId === 'pi-win') {
      approvalSeq = frame.seq;
      record(first, frame, accepted);
    }
  }
  assert.ok(turn, '重置连接补了正在跑那一轮的快照');
  assert.equal(typeof turn.turn, 'object', 'turn 是对象');
  record(first, turn, accepted);
  assert.ok(Number.isInteger(approvalSeq), '先收到 approval 事件');
  await first.cancel();

  // 断开期间窗口接着出事件：确认被处理、这一轮回完
  const resolved = await h.call('POST', '/api/agent/pi-win/approval/wait-req', { decision: 'allow' });
  assert.equal(resolved.status, 200);
  feed(pi.rt, { type: 'tool_execution_end', toolName: 'Bash', toolCallId: 'pi-tool', result: { content: [{ type: 'text', text: 'ok' }] } });
  feed(pi.rt, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '确认后回完' }], stopReason: 'stop' } });
  feed(pi.rt, { type: 'agent_settled' });
  await pi.pending;

  // 从 approval 之前一条重连（客户端还没收到 approval）：approval 本身也要补上，再是 approval:resolved…reply，seq 连着
  const since = approvalSeq - 1;
  const again = await openFeed(t, h.base, `/api/v1/agents/events?server=${encodeURIComponent(server)}&since=${since}`, token);
  t.after(() => again.cancel());
  const replayed = [];
  for (let count = 0; count < 40; count += 1) {
    let frame;
    try { frame = await nextFrame(again, '补发的事件'); } catch { break; }
    replayed.push(frame);
    if (frame.type === 'reply') break;
  }
  const hello2 = replayed[0];
  assert.deepEqual([hello2.type, hello2.reset], ['hello', false], '带对齐的 server+since 重连不算重置');
  const replayedEvents = replayed.slice(1);
  const firstReplay = replayedEvents[0];
  assert.equal(firstReplay.type, 'approval', '补发的第一条就是断开时还没收到的 approval');
  assert.equal(firstReplay.requestId, 'wait-req', '补回来的正是那一条 approval');
  const resolvedFrame = replayed.find(frame => frame.type === 'approval:resolved');
  const replyFrame = replayed.find(frame => frame.type === 'reply');
  assert.ok(resolvedFrame && resolvedFrame.requestId === 'wait-req', '断开期间的 approval:resolved 补上了');
  assert.ok(replyFrame && replyFrame.text === '确认后回完', '断开期间的 reply 补上了');
  const seqs = replayedEvents.filter(frame => Number.isInteger(frame.seq)).map(frame => frame.seq);
  assert.equal(seqs[0], since + 1, '补发从 since 的下一条开始');
  assert.deepEqual(seqs, seqs.map((_, index) => since + 1 + index), 'seq 连着，不缺不重');
  for (const frame of replayed) if (rowFor(frame.type, frame.phase)) record(again, frame, accepted);
  for (const frame of accepted) conformOne(frame, `断线补发 ${eventKey(frame)}`);

  // since 早于缓冲：连别的窗口的旧事件都淘汰了，从 0 重连先收 stale
  for (let count = 0; count < 21_000; count += 1) h.ctx.manager.emit('state', { agent: 'flood-win', state: 'busy' });
  const staleFeed = await openFeed(t, h.base, `/api/v1/agents/events?server=${encodeURIComponent(server)}&since=0`, token);
  t.after(() => staleFeed.cancel());
  const stale = [];
  for (let count = 0; count < 20; count += 1) {
    let frame;
    try { frame = await nextFrame(staleFeed, 'stale'); } catch { break; }
    stale.push(frame);
    if (frame.type === 'stale' && frame.windowId === 'flood-win') { record(staleFeed, frame, accepted); break; }
  }
  assert.ok(stale.some(frame => frame.type === 'stale' && frame.windowId === 'flood-win'), 'since 早于缓冲时先收到 stale');
  assert.deepEqual([stale[0].type, stale[0].reset], ['hello', false], '同一个 server、since 合法：连接不整份重置');
  const firstFlood = stale.find(frame => frame.windowId === 'flood-win');
  assert.equal(firstFlood.type, 'stale', 'flood-win 的第一条就是 stale（排在它任何补发事件前面）');
});

test('中途出错：Claude 与 pi 两种窗口各跑一轮真失败的，error 事件对表', { timeout: 60000 }, async t => {
  const h = await bootV1(t, windows(t));
  const spawned = installSpawn(h);
  const { token } = await pair(h);
  const feedStream = await openFeed(t, h.base, '/api/v1/agents/events', token);
  t.after(() => feedStream.cancel());

  const accepted = [];
  // 从真发消息入口起一轮（假进程），先喂几条事件，再让各家用自己的方式中途失败；不替换 runtime/runner/send。
  const failTurn = async (id, drive) => {
    const posted = await h.call('POST', `/api/agent/${id}/chat`, { message: '会失败的一轮' });
    assert.equal(posted.status, 200);
    const rt = h.ctx.manager.runtime(id);
    const proc = spawned.at(-1);
    assert.ok(proc, `${id} 没起进程`);
    drive(rt);
    let errorFrame = null;
    for (let count = 0; count < 40 && !errorFrame; count += 1) {
      const frame = await nextFrame(feedStream, `${id} 的 error`);
      if (frame.type === 'error' && frame.windowId === id) errorFrame = frame;
    }
    assert.ok(errorFrame, `${id} 的 error 真发出来了`);
    record(feedStream, errorFrame, accepted);
    return errorFrame;
  };

  // Claude：result 带 is_error ⇒ runner 发 failure(reported) ⇒ 路由 catch 广播 error
  const claudeError = await failTurn('claude-err', rt => {
    feed(rt, { type: 'system', subtype: 'init', session_id: 'claude-session' });
    feed(rt, { type: 'assistant', message: { content: [{ type: 'text', text: '先说一句' }] } });
    feed(rt, { type: 'result', is_error: true, result: '这一轮中途出错' });
  });

  // pi：这一轮的消息 stopReason=error，agent_settled 收尾成 failure(reported) ⇒ 路由 catch 广播 error
  const piError = await failTurn('pi-err', rt => {
    feed(rt, { type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-session' } });
    feed(rt, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '说一半' } });
    feed(rt, {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: '说一半' }], stopReason: 'error', errorMessage: '这一轮中途出错' },
    });
    feed(rt, { type: 'agent_settled' });
  });

  for (const frame of accepted) conformOne(frame, eventKey(frame));
  // 两家实际都走 reported=true（不带 text）——写进交付用，别照表去凑
  assert.deepEqual([claudeError.reported, claudeError.text], [true, undefined], 'Claude 的 error 是 reported:true、不带 text');
  assert.deepEqual([piError.reported, piError.text], [true, undefined], 'pi 的 error 是 reported:true、不带 text');
});

test('表本身坏了 ⇒ 读表抛错并点出第几行', async t => {
  const good = fs.readFileSync(EVENTS_FILE, 'utf8');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-events-bad-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const write = (name, text) => { const file = path.join(tmp, name); fs.writeFileSync(file, text, 'utf8'); return file; };

  assert.doesNotThrow(() => loadTable(EVENTS_FILE), '好表能读');

  const missingColumn = good.replace(/^state\t-\tstate:string.*$/m, 'state\t-\tstate:string\textra');
  assert.throws(() => loadTable(write('missing.tsv', missingColumn)), /第 \d+ 行不是 6 栏/, '少一栏要红');

  const badType = good.replace('server:string,seq:number,reset:boolean', 'server:str,seq:number,reset:boolean');
  assert.throws(() => loadTable(write('type.tsv', badType)), /第 \d+ 行.*类型名认不得/, '类型名认不得要红');

  const badBrand = good.replace(/\tBrand:Claude\t/, '\tClaude\t');
  assert.throws(() => loadTable(write('brand.tsv', badBrand)), /第 \d+ 行 missing 只许写/, 'missing 栏写错要红');

  const dup = `${good}${good.split('\n').find(line => line.startsWith('state\t'))}\n`;
  assert.throws(() => loadTable(write('dup.tsv', dup)), /第 \d+ 行 type\+phase 重复/, '同 type+phase 重复要红');

  // 代码里那行的一个字段改了名（name→label）⇒ 对表时红，且指向 tool/start 那行
  assert.throws(
    () => conformOne({ type: 'tool', phase: 'start', id: 'x', label: 'Bash', input: 'y' }, 'renamed'),
    /第 \d+ 行 tool\/start 缺必有字段 name/,
  );
});

test('表里每一行都真发出来过', () => {
  const missing = TABLE.filter(row => !covered.has(keyOf(row)));
  assert.deepEqual(missing.map(row => `第 ${row.row} 行 ${keyOf(row)}`), [], '这些行整份测试里一次都没发出来过');
});