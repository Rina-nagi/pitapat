'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { boot, normalizeAgent, os } = require('./routes-helpers.cjs');
const MemoryVectorKeyFile = require('../src/lib/memory-vector-key');

const CLI = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const ASK = '昨天那家螺蛳粉还记得吗';
const HEADER = '【记忆库翻出来的旧事，不是她刚说的话】';
const DAY = 24 * 60 * 60 * 1000;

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-raw-live-'));
  const agentDir = path.join(root, 'pi');
  fs.mkdirSync(agentDir);
  let closed = false;
  const requests = [];
  const documents = [];
  const upstream = http.createServer((req, res) => {
    let input = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { input += chunk; });
    req.on('end', () => {
      const body = JSON.parse(input);
      if (req.url === '/embeddings') {
        res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }));
        return;
      }
      if (req.url === '/rerank') {
        documents.push(body.documents);
        res.end(JSON.stringify({ results: body.documents.map((_, index) => ({ index, relevance_score: 0.9 })) }));
        return;
      }
      const user = [...body.messages].reverse().find(item => item.role === 'user');
      const text = typeof user.content === 'string' ? user.content
        : user.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
      if (text.endsWith(ASK)) requests.push(text);
      const head = { id: 'raw-fixture', object: 'chat.completion.chunk', created: 1, model: 'memory-test' };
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
    const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: {
      fake: { baseUrl: `${baseUrl}/v1`, api: 'openai-completions',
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
    }, { id: 'side', workspace: 'memory-desk', displayName: '旁窗', transport: 'local', runner: 'pi',
      compactKind: 'companion', pi: { provider: 'fake', model: 'memory-test' } }];
    h = await boot(t, agents.map(cfg => normalizeAgent(cfg, workspaces)), {}, { workspaces, agents });
    t.after(async () => {
      for (const child of h.spawned) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'Pi exit', 8000);
      }
      await cleanup();
    });
    const status = async () => {
      const reply = await h.call('GET', '/api/agents/snow/status');
      assert.equal(reply.status, 200, JSON.stringify(reply));
      return reply.body;
    };
    const ready = () => waitFor(async () => {
      const state = await status();
      return state.sessionId && ['busy', 'idle'].includes(state.state) ? state : null;
    }, 'Pi get_state and ready', 55_000);

    const tokenFile = path.join(h.dir, 'auth.json');
    new MemoryVectorKeyFile({ file: MemoryVectorKeyFile.keyFileFor(tokenFile) })
      .write({ apiKey: 'synthetic-vector-key', baseUrl, embedModel: 'embed-model', rerankModel: 'rerank-model',
        savedAt: new Date().toISOString() });
    h.ctx.conversationArchive.ready = true;
    const scope = { partition: '', workspaceId: 'memory-desk' };
    // 两天前的原话落在这一窗的上一段会话里（所以这一轮会翻出来），撤回要的是这一窗自己那一路。
    const seed = (text, { role = 'user', when = new Date(Date.now() - 2 * DAY).toISOString() } = {}) => {
      const metadata = JSON.stringify(role === 'user'
        ? { dm: true, source: 'App', caller: 'dm', localSessionId: 'raw-old-session' } : { caller: 'dm', localSessionId: 'raw-old-session' });
      const info = h.ctx.store.db.prepare('INSERT INTO messages (channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?)')
        .run('dm-snow', role, text, when, metadata);
      const row = h.ctx.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(info.lastInsertRowid));
      h.ctx.conversationArchive.repository.bind(row,
        { id: 'snow', displayName: '假陪伴', runner: 'pi', model: 'memory-test', workspace: 'memory-desk' }, scope);
      return Number(info.lastInsertRowid);
    };
    // 撤回接口只认真会话文件里的切点：给她这条原话补一个能定位的切点（正文、时间不动）。
    const armRetract = (messageId, kept) => {
      const sessionFile = path.join(root, 'raw-retract-session.jsonl');
      fs.writeFileSync(sessionFile, '{"type":"session","id":"raw-retract-session"}\n'
        + '{"type":"message","id":"raw-old-entry","parentId":null}\n');
      const runtime = h.ctx.manager.runtime('snow');
      t.mock.method(runtime, 'currentSessionFile', () => sessionFile);
      const row = h.ctx.store.db.prepare('SELECT metadata FROM messages WHERE id = ?').get(messageId);
      const metadata = { ...JSON.parse(row.metadata), localSessionId: runtime.localSessionId,
        retractBoundary: { runner: 'pi', boundary: { sessionId: 'raw-retract-session', entryId: 'raw-old-entry' },
          startedAfterMessageId: messageId, queuedMessageIds: [messageId],
          preceding: [{ messageId: kept, turnId: 'kept-old-turn' }],
          startedAt: new Date(Date.now() - DAY).toISOString() } };
      h.ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), messageId);
    };
    const chat = async (count) => {
      const response = await h.call('POST', '/api/agent/snow/chat', { message: ASK });
      assert.equal(response.status, 200, JSON.stringify(response));
      await ready();
      await waitFor(() => requests.length >= count, `fake upstream request ${count}`);
      await waitFor(async () => (await status()).state === 'idle', 'Pi idle');
      return response.status;
    };
    const monitor = async () => {
      const reply = await h.call('GET', '/api/workspaces/memory-desk/memory/recall-log');
      assert.equal(reply.status, 200, JSON.stringify(reply));
      return reply.body.rounds;
    };
    return { ...h, requests, documents, seed, chat, monitor, scope, ready, armRetract };
  } finally {
    if (!h) await cleanup();
  }
}

test('真后台、真 Pi、本机假上游与假重排：原话真拼进请求、监控 raw 有号有片段，删掉后 excerpt 为 null', { timeout: 120_000 }, async (t) => {
  const h = await liveWindow(t);
  const said = h.seed('还记得那家螺蛳粉的汤底很浓，下次还去');
  const other = h.seed('那家螺蛳粉的酸笋特别脆，记得下次点');
  const replied = h.seed('我也记得那家，汤底很浓', { role: 'assistant' });
  assert.equal((await h.chat(1)), 200);
  const block = h.requests[0];
  assert.ok(block.endsWith(ASK), JSON.stringify(block));
  assert.ok(block.includes(HEADER), JSON.stringify(block));
  const lines = block.split('\n').filter(line => line.startsWith('· 原话｜'));
  assert.equal(lines.length, 2, JSON.stringify(lines));
  assert.ok(lines.some(line => line.includes('螺蛳粉') && line.includes('：')));
  assert.equal(h.documents[0].length, 2);
  const first = await h.monitor();
  assert.equal(first[0].raw.length, 2);
  assert.equal(first[0].raw.length, 2);
  for (const item of first[0].raw) assert.ok(item.excerpt && item.at && item.speaker);
  assert.ok(first[0].raw.some(item => item.excerpt.includes('那家螺蛳粉的汤底很浓')), JSON.stringify(first[0].raw));
  const stored = h.ctx.store.db.prepare('SELECT raw FROM memory_recall_log').all().map(row => row.raw).join('\n');
  assert.equal(stored.includes('那家螺蛳粉的汤底很浓'), false, '表里只存号与分');
  assert.equal(stored.includes(ASK), false);
  t.diagnostic(`${block}\n监控 raw=${JSON.stringify(first[0].raw.map(({ messageId, speaker }) => ({ messageId, speaker })))}`);

  h.armRetract(said, other);
  const retracted = await h.call('POST', '/api/agent/snow/rounds/retract', { messageId: said });
  assert.equal(retracted.status, 200, JSON.stringify(retracted.body));
  assert.ok(retracted.body.removed.messageIds.includes(said), JSON.stringify(retracted.body));
  const after = await h.monitor();
  for (const item of after[0].raw) {
    const gone = item.messageId === said || item.messageId === replied;
    assert.equal(item.excerpt === null, gone, JSON.stringify(item));
  }
  assert.equal((await h.call('POST', '/api/agents/snow/session/new', {})).status, 200);
  assert.equal((await h.call('POST', '/api/agent/snow/wake', {})).status, 200);
  const second = await h.chat(2);
  assert.equal(second, 200);
  const again = h.requests[1];
  assert.ok(again.endsWith(ASK), JSON.stringify(again));
  assert.ok(again.includes(HEADER), '没撤回的那条仍拼在块里');
  const next = await h.monitor();
  assert.equal(next.length >= 2, true);
  assert.ok(again.includes('那家螺蛳粉的酸笋特别脆'), '没撤回的那条仍能召回');
  assert.equal(again.includes('还记得那家螺蛳粉的汤底很浓'), false, '撤回的那段不再出现');
  assert.deepEqual(next[0].raw.map(item => item.messageId), [other]);
  t.diagnostic(`撤回后同一句：${again}\n监控 raw=${JSON.stringify(next[0].raw)}`);
});