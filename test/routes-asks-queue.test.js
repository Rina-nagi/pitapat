const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');

// 通用版（没有家桥那半）：主窗正在一轮里时，副窗挂一件待拍板，回包不等
// 主窗把那条【待拍板 #N】那一轮跑完——话进了它的队就回 201。抄送那份也不再排在
// 回给的那一只后面，几份一起递出去。
//
// 真的：manager / runtime / dispatcher（server.js 装的那样）。假的只有脑子——一个
// node 小脚本，收到的那一轮「LONG-TURN」先睡 9 秒（主窗正在一轮里），别的立刻结束；
// 每一轮收到的字都追加进一个文件，用来认「接着跑的是哪一轮」。

function fakeBrain(workDir) {
  const turnsFile = path.join(workDir, 'turns.jsonl');
  const script = path.join(workDir, 'brain.cjs');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    let input = '';
    process.stdin.on('data', (chunk) => { input += chunk; });
    process.stdin.on('end', () => {
      fs.appendFileSync(process.argv[2], JSON.stringify(input) + '\\n');
      if (input.includes('FAIL-DELIVERY')) process.exit(1);
      if (input.includes('LONG-TURN')) setTimeout(() => process.exit(0), 9000);
      else process.exit(0);
    });
  `);
  const turns = () => (fs.existsSync(turnsFile)
    ? fs.readFileSync(turnsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []);
  return { script, turns };
}

test('generic build: a side ask answers 201 once the line is queued behind the busy main window', { timeout: 60000 }, async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mou839-queue-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const brain = fakeBrain(workDir);
  const roster = [
    { id: 'w-main', displayName: '主窗', workspace: 'ws-main', transport: 'local', runner: 'exec',
      exec: { command: process.execPath, args: [brain.script, path.join(workDir, 'turns.jsonl')] }, workDir },
    { id: 'w-side', displayName: '侧一', workspace: 'ws-main', transport: 'local', runner: 'exec',
      exec: { command: process.execPath, args: [brain.script, path.join(workDir, 'turns.jsonl')] }, workDir,
      side: { parent: 'w-main', branch: 'b', parentThread: 'm' } },
  ].map(normalizeAgent);
  const workspaces = [{ id: 'ws-main', displayName: 'M', workDir }];
  const { call, ctx, dir } = await boot(t, roster, { workspaces }, { workspaces, agents: roster });
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'ws-main' }));

  const until = async (pred, what) => {
    for (let i = 0; i < 600; i++) {
      if (await pred()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`${what} did not happen`);
  };

  // 主窗正在一轮里：这一轮是慢的
  const runtime = ctx.manager.runtime('w-main');
  void ctx.manager.sendBackgroundMessage('w-main', 'LONG-TURN 长活', { showReply: false });
  await until(() => runtime.currentJob, 'the main window started its long turn');

  const made = await call('POST', '/api/threads', { name: '线甲', owner: 'w-side', kind: 'main' });
  assert.equal(made.status, 200, JSON.stringify(made.body));

  // 副窗挂一件待拍板 ⇒ 几秒内回 201，不等主窗那一轮跑完
  const started = Date.now();
  const asked = await call('POST', `/api/threads/${encodeURIComponent('线甲')}/asks`,
    { text: '这条线要不要开' }, { token: ctx.scopedTokens.create('w-side') });
  const elapsed = Date.now() - started;
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.deepEqual(asked.body.undelivered, [], '进了主窗的队就不算没送到');
  assert.ok(elapsed < 4000, `回包不等那一轮跑完（等了 ${elapsed}ms）`);
  assert.ok(runtime.currentJob, '主窗那一轮这时还在跑');

  // 放行以后，主窗接着跑出【待拍板 #N】那一轮
  await until(() => brain.turns().length >= 2, 'the main window ran the queued ask turn');
  assert.match(brain.turns()[1], new RegExp(`【待拍板 #${asked.body.ask.id}】`),
    '递进队的正是那条待拍板');

  // 进了队以后那一轮出错：不回包，只记一行 server-log（哪件待拍板、哪扇窗）
  const replied = await call('POST', `/api/asks/${asked.body.ask.id}/reply`, { to: 'w-main', text: 'FAIL-DELIVERY' });
  assert.equal(replied.status, 200, JSON.stringify(replied.body));
  assert.deepEqual(replied.body.undelivered, [], '已经进了队，不算没送到');
  await until(() => ctx.logbook.query({ q: '那一轮没跑成', limit: 20 }).entries
    .some((entry) => entry.text.includes(`待拍板 #${asked.body.ask.id}`) && entry.text.includes('w-main')),
  'the failed turn left one log line naming the ask and the window');
});