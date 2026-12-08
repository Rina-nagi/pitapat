'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const DmAttachments = require('../src/lib/dm-attachments');
const { family, group, groups } = require('./home-move-fixture.cjs');

async function exclusive(file) {
  const script = `$ErrorActionPreference='Stop';$f=[IO.File]::Open('${file.replaceAll("'", "''")}',[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);try{[Console]::WriteLine('locked');[Console]::Out.Flush();[Console]::In.ReadLine()|Out-Null}finally{$f.Dispose()}`;
  const scriptFile = `${file}.lock.ps1`;
  fs.writeFileSync(scriptFile, '\ufeff' + script, { flag: 'wx' });
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', scriptFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const exited = once(child, 'exit');
  let timer;
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('waiting for native exclusive file handle')), 10000);
    })]);
    assert.match(String(ready), /locked/, stderr);
    assert.throws(() => fs.readFileSync(file), error => ['EACCES', 'EPERM', 'EBUSY'].includes(error.code), '原生独占句柄确实挡住 Node 读取：' + stderr);
  } catch (error) { child.kill(); await exited; throw error; }
  finally { clearTimeout(timer); }
  return async () => {
    child.stdin.end('\n');
    try { await Promise.race([exited, new Promise((_, reject) => {
      timer = setTimeout(() => { child.kill(); reject(new Error('native exclusive handle did not release')); }, 10000);
    })]); } finally { clearTimeout(timer); }
  };
}

test('附件三格：拷进 B 目录且可下载、缺文件仍缺、读不了保留并在释放后重试', async t => {
  const h = await family(t), source = new DmAttachments(h.peer.root, 'group');
  const bytes = Buffer.alloc(700 * 1024, 91);
  const records = source.save([
    { name: '中文 空格.bin', type: 'application/octet-stream', data: bytes.toString('base64') },
    { name: '被占用.txt', type: 'text/plain', data: Buffer.from('放开以后才能读').toString('base64') },
  ]).records;
  const missing = { ...records[0], path: path.join(path.dirname(records[0].path), '本来就没有.bin') };
  group(h.peer, '能读的附件', '2026-01-01T00:00:00.000Z', { attachments: [records[0]] });
  group(h.peer, '本来缺的附件', '2026-01-02T00:00:00.000Z', { attachments: [missing] });
  group(h.peer, '临时读不了的附件', '2026-01-03T00:00:00.000Z', { attachments: [records[1]] });
  let blocked = true, release;
  if (process.platform === 'win32') release = await exclusive(records[1].path);
  else {
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', function(file, ...args) {
      if (blocked && file === records[1].path) throw Object.assign(new Error('fixture permission refusal'), { code: 'EACCES' });
      return read.call(this, file, ...args);
    });
    release = async () => { blocked = false; };
  }
  try {
    await assert.rejects(groups(h).run(), error => ['EACCES', 'EPERM', 'EBUSY'].includes(error.code), '读不了不能当缺失文件照搬');
    await t.test('存在的文件在 B 自己目录，下载回同样字节，文件名和类型保真', async () => {
      const row = h.home.ctx.hub.history(200).find(message => message.content === '能读的附件');
      const arrived = JSON.parse(row.metadata).attachments[0], target = new DmAttachments(h.home.root, 'group');
      assert.ok(target.resolve(arrived.path)); assert.notEqual(arrived.path, records[0].path);
      assert.equal(arrived.name, records[0].name); assert.equal(arrived.type, records[0].type);
      assert.deepEqual(fs.readFileSync(arrived.path), bytes);
      const response = await fetch(h.home.baseUrl + '/api/group/attachment?' + new URLSearchParams({ path: arrived.path }),
        { headers: { Authorization: `Bearer ${h.home.token}` } });
      assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    });
    await t.test('本来就缺的文件：消息照搬，B 点开仍是 404', async () => {
      const row = h.home.ctx.hub.history(200).find(message => message.content === '本来缺的附件');
      const missingPath = JSON.parse(row.metadata).attachments[0].path;
      const response = await fetch(h.home.baseUrl + '/api/group/attachment?' + new URLSearchParams({ path: missingPath }),
        { headers: { Authorization: `Bearer ${h.home.token}` } });
      assert.equal(response.status, 404);
    });
    assert.equal(h.peer.ctx.hub.history(200).length, 3, '读不了时旧家整份仍保留');
    assert.equal(h.home.ctx.hub.history(200).length, 2, '只延期读不了的那条');
  } finally { await release(); }
  await t.test('释放原生文件锁或读权限后，下一趟搬成且已到的两条不重复', async () => {
    await groups(h).run();
    assert.equal(h.peer.ctx.hub.history(200).length, 0);
    const rows = h.home.ctx.hub.history(200);
    assert.equal(rows.length, 3);
    const arrived = JSON.parse(rows.find(row => row.content === '临时读不了的附件').metadata).attachments[0];
    assert.equal(fs.readFileSync(arrived.path, 'utf8'), '放开以后才能读');
  });
});
