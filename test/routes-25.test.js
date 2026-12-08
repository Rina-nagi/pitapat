const { assert, boot, normalizeAgent, path, test, untilDone } = require('./routes-helpers.cjs');


// ---------------------------------------------------------------------------
// 她回一条待拍板给成员上那扇窗 ⇒ 那一句上成员那扇窗、家里待递清掉、
// 两边对话里都看不到。家这台是真 app（真 thread-asks / dispatch / pending-dms），
// 成员那台是真 app + 真 HomeBridge + 假进程。
test('她回给成员上的一扇窗：后台话留在家里、成员连上递一次、两边对话都不多一行', { timeout: 60000 }, async (t) => {
  const homeCrew = [normalizeAgent({ id: 'w-home', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: '家窗' }),
  normalizeAgent({ id: 'w-term', transport: 'terminal', terminal: { adapter: 'none' } })];
  const home = await boot(t, homeCrew);
  // 家里先有那扇窗（成员推过名册的那种登记）
  const registered = await home.call('POST', '/api/group/roster', { device: 'dev-b', entries: [
    { id: 'mouseb-side', name: 'B 线', mouse: 'mouseb', kind: 'side', thread: '线甲' }] });
  assert.equal(registered.status, 200);
  const made = await home.call('POST', '/api/projects', { name: '现场项目', prefix: 'MOU' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const threaded = await home.call('POST', '/api/threads', { name: '线甲', owner: 'mouseb', project: made.body.id });
  assert.equal(threaded.status, 200, JSON.stringify(threaded.body));
  const scoped = home.ctx.scopedTokens.create('mouseb-side');
  const asked = await home.call('POST', `/api/threads/${encodeURIComponent('线甲')}/asks`,
    { text: '这条线要不要开？' }, { token: scoped });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const ask = asked.body.ask;

  const homeTurns = [];
  home.ctx.manager.runtime('w-home').send = async (text, options) => {
    homeTurns.push({ text, options });
    return { text: '' };
  };
  const replied = await home.call('POST', `/api/asks/${ask.id}/reply`, { text: '开，交给你' });
  assert.equal(replied.status, 200, JSON.stringify(replied.body));
  assert.deepEqual(replied.body.undelivered, [], '经桥窗口不算「没送到」');
  const pendingHome = async () => (await home.call('GET', '/api/dm/pending')).body.pending;
  const held = await pendingHome();
  assert.equal(held.length, 1);
  assert.deepEqual([held[0].type, held[0].target], ['background', 'mouseb-side']);
  assert.deepEqual(held[0].ask, { id: ask.id, thread: '线甲' }, '待拍板号、线名跟着存');
  assert.equal(homeTurns.length, 0, '家本机那扇窗没收到它');
  assert.deepEqual(home.ctx.store.msg.all.all('dm-mouseb-side'), [], '她跟那只鼠的对话里一行都没多');
  assert.ok(home.ctx.store.threadLog.byThread.all('线甲')
    .some(row => row.what.includes(`回复了待拍板 #${ask.id}`)), '家里本机那行日志照旧');

  // 成员连上 ⇒ 立刻拉一次 ⇒ 那扇窗起来一轮后台话，字一字不差
  const memberTokenFile = path.join(home.dir, 'auth.json');
  const member = await boot(t, [normalizeAgent({ id: 'w-b', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'B 线',
    homeIdentity: { id: 'mouseb-side', aliases: [] } })], {
    homeBridge: { kind: 'mousecrew', privateUrl: home.base, publicUrl: home.base, tokenFile: memberTokenFile },
  });
  const memberTurns = [];
  member.ctx.manager.runtime('w-b').send = async (text, options) => {
    memberTurns.push({ text, options });
    return { text: '' };
  };
  member.ctx.homeBridge.start();
  const untilAsync = async (work, what) => {
    for (let i = 0; i < 400; i++) { if (await work()) return; await new Promise(r => setTimeout(r, 100)); }
    assert.fail(`${what} did not settle`);
  };
  await untilDone(() => memberTurns.length === 1, 'background line reached the member window');
  assert.equal(memberTurns[0].text, held[0].content, '字一字不差（⛔ 私聊信封、⛔ 家里来的抬头）');
  assert.equal(memberTurns[0].options.showReply, false, '不显示回话');
  assert.equal(memberTurns[0].options.source, 'background');
  await untilAsync(async () => (await pendingHome()).length === 0, 'home dropped its copy on the receipt');
  assert.equal(memberTurns.length, 1, '只进一次');
  assert.deepEqual(member.ctx.store.msg.all.all('dm-w-b'), [], '成员这边那只鼠的对话里一行都没多');
  assert.deepEqual(home.ctx.store.msg.all.all('dm-mouseb-side'), [], '家这边也是');
  assert.deepEqual(home.ctx.store.threadLog.byThread.all('线甲').filter(row => row.what.includes('没递到')), [],
    '递到了就不写「没递到」');

  // 家本机窗口：同一条待拍板回给本机那扇窗 ⇒ 照旧本机后台话，待递盘不多一条
  const localReply = await home.call('POST', `/api/asks/${ask.id}/reply`, { to: 'w-home', text: '本机那句' });
  assert.equal(localReply.status, 200);
  assert.deepEqual(localReply.body.undelivered, []);
  await untilDone(() => homeTurns.length === 1, 'local window got its background turn');
  assert.ok(homeTurns[0].text.includes('她的回复：本机那句'), '本机那扇窗收到的是同一段正文');
  const { onStart, ...homeOptions } = homeTurns[0].options;
  assert.equal(typeof onStart, 'function', '这一轮开始时落「收到后台消息」那一行');
  assert.deepEqual(homeOptions, { source: 'background', showReply: false, caller: 'thread-asks' },
    '本机那扇窗收到的其余选项和今天一样（待拍板号不外泄）');
  assert.deepEqual(await pendingHome(), [], '本机窗口不往待递盘里存');

  // 抄送给她回的同一件事：那条线照旧，经桥那扇窗一样收到一条
  const ccReply = await home.call('POST', `/api/asks/${ask.id}/reply`,
    { to: 'w-home', cc: ['mouseb-side'], text: '抄送那句' });
  assert.equal(ccReply.status, 200, JSON.stringify(ccReply.body));
  assert.deepEqual(ccReply.body.undelivered, [], '抄送那份也算送到');
  await untilAsync(() => memberTurns.length === 2, 'the cc copy reached the member window on the next poll');
  assert.ok(memberTurns[1].text.includes('抄送那句'), '抄送那份进的是同一扇窗');
  assert.equal(memberTurns[1].options.showReply, false);
  await untilAsync(async () => (await pendingHome()).length === 0, 'the cc copy was receipted too');

  // 同一件回复，本机那扇窗和成员那扇窗收到的字整串一样（⛔ 两边各拼一份）
  const same = '两边整串比这一句';
  assert.equal((await home.call('POST', `/api/asks/${ask.id}/reply`, { to: 'w-home', text: same })).status, 200);
  assert.equal((await home.call('POST', `/api/asks/${ask.id}/reply`, { to: 'mouseb-side', text: same })).status, 200);
  await untilAsync(() => memberTurns.length === 3, 'the same line reached the member window');
  await untilDone(() => homeTurns.length === 3, 'local window got the same line');
  assert.equal(memberTurns[2].text, homeTurns[2].text, '同一件回复，两边整串一样');

  // 手写的拉取窗口：照旧递不到，⛔ 给它存
  const termReply = await home.call('POST', `/api/asks/${ask.id}/reply`, { to: 'w-term', text: '拉取窗那句' });
  assert.equal(termReply.status, 200);
  assert.deepEqual(termReply.body.undelivered, ['w-term']);
  assert.deepEqual(await pendingHome(), []);
});
