const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { createReplyAttachmentMcpRouter } = require('../src/routes/reply-attachment-mcp');
// 工具结果只往模型送一份：模型看到的就是 content[0].text 里那份文字。
function payload(result) {
  return JSON.parse(result.content[0].text);
}


const TOKEN = 'reply-attachment-mcp-test-token';

async function listen(t, app) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function clientFor(t, base, agent = 'window-a') {
  const client = new Client({ name: 'reply-attachment-mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/reply-attachment`), {
    requestInit: {
      headers: { Authorization: `Bearer ${TOKEN}`, 'X-Mousecrew-Agent': agent },
    },
  });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

function requireToken(req, res, next) {
  if (req.get('Authorization') !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  return next();
}

test('attach_reply_file writes images and documents through the active direct turn', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-reply-attachment-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const picture = path.join(dir, 'generated-images', 'proof.png');
  fs.mkdirSync(path.dirname(picture));
  fs.writeFileSync(picture, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
  const processes = [];
  const cfg = normalizeAgent({
    id: 'window-a', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    spawn: () => {
      const proc = fakeProcess();
      processes.push(proc);
      return proc;
    },
  });
  t.after(() => manager.destroyAll());
  const app = express();
  app.use(express.json());
  app.use(createReplyAttachmentMcpRouter({ manager, requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base);

  const [tool] = (await client.listTools()).tools;
  assert.equal(tool.name, 'attach_reply_file');
  assert.match(tool.description, /other files.*documents/i);
  const { LIMITS } = require('../src/lib/dm-attachments');
  assert.equal(tool.inputSchema.properties.paths.maxItems, LIMITS.count);
  const inactive = await client.callTool({
    name: tool.name, arguments: { paths: ['generated-images/proof.png'] },
  });
  assert.equal(inactive.isError, true);
  assert.match(inactive.content[0].text, /active reply turn/);

  const runtime = manager.runtime('window-a');
  const work = runtime.send('send proof', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  const attached = await client.callTool({
    name: tool.name, arguments: { paths: ['generated-images/proof.png'] },
  });
  assert.equal(attached.isError, undefined);
  assert.equal(attached.structuredContent, undefined);
  assert.equal(payload(attached).attachments.length, 1);

  const report = path.join(dir, 'report.pdf');
  fs.writeFileSync(report, '%PDF-1.7\nproof');
  const attachedDocument = await client.callTool({
    name: tool.name, arguments: { paths: ['report.pdf'] },
  });
  assert.equal(attachedDocument.isError, undefined);
  assert.equal(payload(attachedDocument).attachments[0].type, 'application/octet-stream');

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-reply-attachment-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsidePicture = path.join(outside, 'outside.png');
  fs.writeFileSync(outsidePicture, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2]));
  const linkedPicture = path.join(dir, 'linked.png');
  fs.symlinkSync(outsidePicture, linkedPicture);
  const directory = path.join(dir, 'directory');
  fs.mkdirSync(directory);
  const oversized = path.join(dir, 'oversized.png');
  fs.writeFileSync(oversized, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.alloc((4 * 1024 * 1024) + 1 - 8),
  ]));
  for (const [paths, reason] of [
    [[outsidePicture], /inside the workspace/],
    [[linkedPicture], /inside the workspace/],
    [[directory], /must be a file inside the workspace/],
    [[oversized], /第 1 个文件有 .* MB，单个最多 4 MB。/],
    [Array(LIMITS.count - 1).fill(picture), /一条消息最多带 \d+ 个附件，这条带了 \d+ 个，分几条发吧。/],
  ]) {
    const rejected = await client.callTool({ name: tool.name, arguments: { paths } });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, reason);
  }
  processes[0].say({ type: 'result', result: '', session_id: 'reply-attachment-mcp-session' });
  assert.deepEqual((await work).attachments, [
    ...payload(attached).attachments,
    ...payload(attachedDocument).attachments,
  ]);

  const group = runtime.send('group turn', { source: 'group' });
  const wrongSource = await client.callTool({
    name: tool.name, arguments: { paths: [picture] },
  });
  assert.equal(wrongSource.isError, true);
  assert.match(wrongSource.content[0].text, /direct-message/);
  processes[0].say({ type: 'result', result: 'done', session_id: 'reply-attachment-mcp-session' });
  await group;

  const hidden = runtime.send('hidden turn', { source: 'background', showReply: false });
  const hiddenResult = await client.callTool({
    name: tool.name, arguments: { paths: [picture] },
  });
  assert.equal(hiddenResult.isError, true);
  assert.match(hiddenResult.content[0].text, /reply does not go to her/);
  processes[0].say({ type: 'result', result: '', session_id: 'reply-attachment-mcp-session' });
  await hidden;
});
