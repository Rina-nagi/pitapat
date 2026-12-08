'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { boot, normalizeAgent, os } = require('./routes-helpers.cjs');
const MemoryLibrary = require('../src/lib/memory-library');

const CLI = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const ASK = '北海道下雪了吗';
const OLD = '【记忆库翻出来的旧事，不是她刚说的话】';

async function waitFor(read, label, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function liveWindow(t) {
  assert.ok(fs.existsSync(CLI), 'bundled Pi CLI must be installed for the live test');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-recall-live-'));
  const agentDir = path.join(root, 'pi');
  fs.mkdirSync(agentDir);
  let closed = false;
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let input = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { input += chunk; });
    req.on('end', () => {
      const request = JSON.parse(input);
      const user = [...request.messages].reverse().find(item => item.role === 'user');
      const text = typeof user.content === 'string' ? user.content
        : user.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
      if (text.endsWith(ASK)) requests.push(text);
      const head = { id: 'recall-fixture', object: 'chat.completion.chunk', created: 1, model: 'memory-test' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: '回环收到。' }, null], [{}, 'stop']]) {
        res.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
  });
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    await new Promise(resolve => { upstream.closeAllConnections(); upstream.close(resolve); });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  let h;
  try {
    const env = require('./server-cli-fixture.cjs').cleanEnv(root);
    const sandbox = process.platform === 'darwin' ? ['/usr/bin/sandbox-exec', '-p',
      '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote unix-socket)) (allow network-outbound (remote ip "localhost:*"))'] : [];
    if (sandbox.length) {
      const probe = spawnSync(sandbox[0], [...sandbox.slice(1), '/usr/bin/curl', '-fsS', '--connect-timeout', '3',
        'https://api.openai.com'], { env, encoding: 'utf8', timeout: 5000 });
      assert.equal(probe.status, 7, 'sandbox must make curl fail to connect before Pi starts');
      t.diagnostic('Mac 断网沙箱：curl https://api.openai.com 退出 7');
    }
    await new Promise((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve); });
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: {
      fake: { baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, api: 'openai-completions',
        apiKey: 'synthetic-local-fixture', models: [{ id: 'memory-test', contextWindow: 200000, maxTokens: 1000 }] },
    } }));
    const workspaces = [{ id: 'memory-desk', displayName: '假家', workDir: root }];
    const agents = [{
      id: 'snow', workspace: 'memory-desk', displayName: '假陪伴', transport: 'local', runner: 'pi',
      compactKind: 'companion', permissions: 'never', localMcp: false, kimiCu: false,
      autoCompact: false, autoWash: { enabled: false },
      pi: { provider: 'fake', model: 'memory-test', sessionDir: path.join(root, 'sessions'),
        command: [...sandbox, process.execPath, CLI], extensions: [], args: ['--no-skills'],
        env: { ...env, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), PI_CODING_AGENT_DIR: agentDir,
          PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1' } },
    }];
    h = await boot(t, agents.map(cfg => normalizeAgent(cfg, workspaces)), {}, { workspaces, agents });
    t.after(async () => {
      // boot's hook signals the window before cleanup; wait on its original child handle.
      for (const child of h.spawned) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'Pi exit', 8000);
      }
      await cleanup();
    });

    const library = new MemoryLibrary({ store: h.ctx.store, archive: { exportFor: () => [] } });
    const [snow, other] = library.write({ workspaceId: 'memory-desk', partition: '' }, [
      { title: '雪夜', content: '木屋外下了一夜雪。', triggers: ['北海道'], happenedAt: '2024-02-02' },
      { title: '海岛', content: '渡船靠岸时看见成群海鸥。', triggers: ['冲绳'] },
    ], { source: 'hand' });
    assert.ok(snow.id && other.id, JSON.stringify([snow, other]));
    const status = async () => {
      const reply = await h.call('GET', '/api/agents/snow/status');
      assert.equal(reply.status, 200, JSON.stringify(reply));
      assert.notEqual(reply.body.state, 'error', JSON.stringify(reply.body));
      return reply.body;
    };
    // The request deadline starts after the real Pi RPC handshake, not at spawn.
    const ready = () => waitFor(async () => {
      const state = await status();
      return state.sessionId && ['busy', 'idle'].includes(state.state) ? state : null;
    }, 'Pi get_state and ready', 55_000);
    const chat = async (count) => {
      const response = await h.call('POST', '/api/agent/snow/chat', { message: ASK });
      assert.equal(response.status, 200, JSON.stringify(response));
      await ready();
      await waitFor(() => requests.length >= count, `fake upstream request ${count}`);
      await waitFor(async () => (await status()).state === 'idle', 'Pi idle');
      assert.equal(requests.length, count);
      return response.status;
    };
    const sessions = async () => {
      const reply = await h.call('GET', '/api/agents/snow/sessions');
      assert.equal(reply.status, 200);
      return reply.body;
    };
    const originals = () => h.ctx.store.db.prepare("SELECT content FROM messages WHERE channel = 'dm-snow' AND role = 'user' ORDER BY id").all()
      .map(row => row.content);
    return { ...h, ready, chat, sessions, originals, requests, entryId: snow.id };
  } finally {
    if (!h) await cleanup();
  }
}

const remembered = `${OLD}\n· 2024-02-02｜雪夜：木屋外下了一夜雪。`;
const currentTitle = (sessions) => sessions.sessions.find(session => session.localSessionId === sessions.currentLocalSessionId)?.title;

test('真后台、真 Pi、本机假上游：冷窗首话标题是原话，本段第二次不带旧事', { timeout: 80_000 }, async (t) => {
  const h = await liveWindow(t);
  assert.equal((await h.sessions()).current, null);
  const first = await h.chat(1);
  assert.ok(h.requests[0].endsWith(`${remembered}\n\n${ASK}`), JSON.stringify(h.requests[0]));
  const monitor = () => h.call('GET', '/api/workspaces/memory-desk/memory/recall-log');
  const firstMonitor = await monitor();
  assert.equal(firstMonitor.status, 200);
  assert.equal(firstMonitor.body.rounds.length, 1);
  assert.equal(firstMonitor.body.rounds[0].surfaced[0].entryId, h.entryId);
  assert.equal(firstMonitor.body.rounds[0].messageExcerpt, ASK);
  assert.equal(currentTitle(await h.sessions()), ASK);
  const second = await h.chat(2);
  assert.ok(h.requests[1].endsWith(ASK) && !h.requests[1].includes(OLD), JSON.stringify(h.requests[1]));
  const next = await monitor();
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.rounds[0].surfaced, []);
  assert.equal(next.body.rounds[0].blocked[0].reason, 'already_surfaced');
  assert.deepEqual(h.originals(), [ASK, ASK]);
  t.diagnostic(`${remembered}\n私聊 HTTP ${first} / ${second}；监控 HTTP ${firstMonitor.status} / ${next.status}；第二轮 already_surfaced`);
});

test('已握手的空会话先建后说：命中旧事，标题仍只用她的原话', { timeout: 80_000 }, async (t) => {
  const h = await liveWindow(t);
  assert.equal((await h.call('POST', '/api/agents/snow/session/new', {})).status, 200);
  const wake = await h.call('POST', '/api/agent/snow/wake', {});
  assert.equal(wake.status, 200);
  assert.equal(wake.body.ok, true);
  const ready = await h.ready();
  const empty = await h.sessions();
  assert.equal(empty.current, ready.sessionId);
  assert.ok(empty.currentLocalSessionId);
  assert.equal(currentTitle(h.ctx.manager.runtime('snow').listSessions()), null);
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.originals(), []);
  await h.chat(1);
  assert.ok(h.requests[0].endsWith(`${remembered}\n\n${ASK}`), JSON.stringify(h.requests[0]));
  const named = await h.sessions();
  assert.equal(named.current, empty.current);
  assert.equal(named.currentLocalSessionId, empty.currentLocalSessionId);
  assert.equal(currentTitle(named), ASK);
});
