// 生死表 A 逐格 + 动作、计划、叫主人、挂线。真 build + 真 HTTP + 临时库。
// eq 逐格收进 fails，最后一条断言一次报全。
const { createDeliveryFlowStub } = require('./delivery-flow-stub.cjs');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const bus = require('../src/lib/event-bus');

const TOKEN = 'test-token-abcdefghijklmnop';
const CREW = [
  { id: 'backend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'auditor', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'frontend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
].map(normalizeAgent);

let pass = 0; const fails = [];
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1;
  else { fails.push(label); console.log(`✗ ${label}\n    实得 ${JSON.stringify(got)}\n    期望 ${JSON.stringify(want)}`); }
}
function note(...a) { console.log('  ·', ...a); }


test('contract death table A + actions + plan-done wake, cell by cell', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'route-'));
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }));
  fs.chmodSync(tokenFile, 0o600);
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: JSON.parse(JSON.stringify(CREW)) }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'), archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    projects: [{ id: 'app', name: 'Application', prefix: 'APP' }],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [],
  };
  // Cleanup registers before build(): a build() that throws midway leaves a
  // half-built context and an armed fs.watch — without teardown the worker hangs.
  let ctx = null;
  let server = null;
  t.after(async () => {
    try { bus.off('group:dispatch_mentions', onMention); } catch {}
    try { ctx?.meetings.detach(); ctx?.projectDocuments.detach(); ctx?.hub.detach(); ctx?.dispatcher.detach(); } catch {}
    try { ctx?.lifetick.stop(); } catch {}
    try { ctx?.manager.destroyAll(); ctx?.logbook.close(); await ctx?.store.close(); } catch {}
    try { server?.closeAllConnections?.(); server?.close(); } catch {}
    for (const h of process._getActiveHandles()) {
      try { if (h.constructor.name === 'FSWatcher') h.close(); } catch {}
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const deliveryFlow = createDeliveryFlowStub({
    onStamp: (order, flow) => ctx.store.order.setDeliveryFlow.run(JSON.stringify(flow), order.id),
  });
  ctx = build({ config, agents: CREW, roster: JSON.parse(JSON.stringify(CREW)), agentsFile }, { deliveryFlow });
  server = http.createServer(ctx.app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const scoped = ctx.scopedTokens.create('backend');
  const call = async (method, route, body, options = {}) => {
    let token = Object.hasOwn(options, 'token') ? options.token : TOKEN;
    let requestBody = body;
    if (!Object.hasOwn(options, 'token')) {
      const match = route.match(/^\/api\/threads\/([^/?]+)/);
      const row = match ? ctx.store.thread.get.get(decodeURIComponent(match[1])) : null;
      if (row && ((row.space || 'public') === 'private'
          || (method === 'PATCH' && body?.field === 'space'))) {
        token = scoped;
        if (/\/(?:promote|demote|start|tick|close|log|asks)$/.test(route) && body) {
          requestBody = { ...body, who: 'backend' };
        }
      }
    }
    const res = await fetch(base + route, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
    });
    let json = null; try { json = await res.json(); } catch {}
    return { status: res.status, body: json };
  };
  const db = ctx.store.db;
  const mentions = [];
  const onMention = (e) => { if (e.caller === 'thread:plan-done') mentions.push(e); };
  bus.on('group:dispatch_mentions', onMention);

  let seq = 0; const uniq = (p) => `${p}-${++seq}`;
  const O = 'backend';
  const P = (n) => encodeURIComponent(n);
  const get = async (n, q = '') => (await call('GET', `/api/threads/${P(n)}${q}`)).body;
  const mk = {
    async md(n = uniq('md')) { const r = await call('POST', '/api/threads', { name: n, owner: O, next: '定到A', project: 'app' }); if (r.status !== 200) throw new Error(JSON.stringify(r)); return n; },
    async mb(n = uniq('mb')) { await mk.md(n); const r = await call('POST', `/api/threads/${P(n)}/promote`, { who: 'x', design_doc: 'd.md', plan_items: ['a', 'b'], next: 'go' }); if (r.status !== 200) throw new Error(JSON.stringify(r)); return n; },
    async mf(n = uniq('mf')) { await mk.mb(n); await call('POST', `/api/threads/${P(n)}/finish`, { snapshot: 's' }); return n; },
    async br(n = uniq('br')) { const p = await mk.mb(); const r = await call('POST', '/api/threads', { name: n, owner: O, kind: 'branch', parent: p }); if (r.status !== 200) throw new Error(JSON.stringify(r)); await call('POST', `/api/threads/${P(n)}/plan`, { items: ['x', 'y'] }); return n; },
    async pi(n = uniq('pi')) { const r = await call('POST', '/api/threads', { name: n, owner: O, space: 'private', goal: 'g', next: '下一步' }); if (r.status !== 200) throw new Error(JSON.stringify(r)); return n; },
    async pd(n = uniq('pd')) { await mk.pi(n); await call('POST', `/api/threads/${P(n)}/start`, { who: 'x' }); return n; },
    async pf(n = uniq('pf')) { await mk.pi(n); await call('POST', `/api/threads/${P(n)}/close`, { who: 'x' }); return n; },
  };
  const COLS = ['md', 'mb', 'mf', 'br', 'pi', 'pd', 'pf'];
  const NAME = { md: '主线·讨论中', mb: '主线·施工中', mf: '主线·完成', br: '分支·施工中', pi: '私有·新想法', pd: '私有·进行中', pf: '私有·完成' };
  const err = (r) => r.body?.error;
  async function row(label, fn, want) {
    for (const col of COLS) {
      const n = await mk[col]();
      const r = await fn(n, col);
      const w = want[col];
      if (typeof w === 'string') eq(`${label} × ${NAME[col]}`, [r.status, err(r)], [400, w]);
      else if (typeof w === 'function') w(r, n, `${label} × ${NAME[col]}`);
    }
  }
  const ok200 = (extra) => async (r, n, label) => { eq(label, r.status, 200); if (extra) await extra(r, n, label); };
  const statusIs = (s) => ok200(async (r, n, l) => { eq(`${l} 状态`, (await get(n)).status, s); });

  // ---------- 生死表 A ----------
  const body = { who: 'x', design_doc: 'd.md', plan_items: ['a'] };
  await row('promote', (n) => call('POST', `/api/threads/${P(n)}/promote`, body), { md: statusIs('building'), mb: 'bad_state', mf: 'bad_state', br: 'bad_state', pi: 'bad_state', pd: 'bad_state', pf: 'bad_state' });
  {
    const n = await mk.md();
    eq('promote 缺方案', err(await call('POST', `/api/threads/${n}/promote`, { who: 'x', plan_items: ['a'] })), 'need_design');
    eq('promote 缺计划', err(await call('POST', `/api/threads/${n}/promote`, { who: 'x', design_doc: 'd' })), 'need_plan');
    eq('promote plan_items 全空白', err(await call('POST', `/api/threads/${n}/promote`, { who: 'x', design_doc: 'd', plan_items: ['  '] })), 'need_plan');
    eq('promote plan_items 空数组', err(await call('POST', `/api/threads/${n}/promote`, { who: 'x', design_doc: 'd', plan_items: [] })), 'need_plan');
    eq('need_* 拒后线不动', (await get(n)).status, 'discussing');
    const r = await call('POST', `/api/threads/${n}/promote`, { who: 'x', design_doc: 'd', plan_items: ['a', 'a'] });
    note('promote plan_items 重字', r.status, err(r), r.body?.data?.plan?.map((p) => p.text));
  }
  await row('demote', (n) => call('POST', `/api/threads/${P(n)}/demote`, { who: 'x', why: 'w' }), { md: 'bad_state', mb: statusIs('discussing'), mf: statusIs('discussing'), br: 'bad_state', pi: 'bad_state', pd: 'bad_state', pf: 'bad_state' });
  {
    const n = await mk.mb();
    eq('demote 缺 why', err(await call('POST', `/api/threads/${n}/demote`, { who: 'x' })), 'need_why');
    eq('demote why 空白', err(await call('POST', `/api/threads/${n}/demote`, { who: 'x', why: '  ' })), 'need_why');
    const r = await call('POST', `/api/threads/${n}/demote`, { who: 'x', why: 'w' });
    eq('demote next 换回 settled', r.body.data.next, '定到A');
    note('demote 后 settled 栏（服务器清空）', JSON.stringify(r.body.data.settled));
    eq('demote settled 清空（对服务器）', r.body.data.settled, '');
    // settled 空：迁来的线
    const m = await mk.md();
    db.prepare(`UPDATE threads SET status='building', next='原来的下一步', settled='' WHERE name=?`).run(m);
    const r2 = await call('POST', `/api/threads/${m}/demote`, { who: 'x', why: 'w' });
    eq('demote settled 空时留 next', r2.body.data.next, '原来的下一步');
  }
  await row('start', (n) => call('POST', `/api/threads/${P(n)}/start`, { who: 'x' }), { md: 'bad_state', mb: 'bad_state', mf: 'bad_state', br: 'bad_state', pi: statusIs('doing'), pd: 'bad_state', pf: 'bad_state' });
  const tickOk = (st) => ok200(async (r, n, l) => {
    const t = await get(n);
    eq(`${l} 状态`, t.status, st); eq(`${l} next 清空`, t.next, '');
    eq(`${l} 日志`, t.log.at(-1).what, '做完：下一步');
  });
  await row('tick,next有字', (n) => call('POST', `/api/threads/${P(n)}/tick`, { who: 'x' }), { md: 'bad_state', mb: 'bad_state', mf: 'bad_state', br: 'bad_state', pi: tickOk('doing'), pd: tickOk('doing'), pf: 'bad_state' });
  await row('tick,next空', async (n) => { db.prepare(`UPDATE threads SET next='' WHERE name=?`).run(n); return call('POST', `/api/threads/${P(n)}/tick`, { who: 'x' }); }, { md: 'bad_state', mb: 'bad_state', mf: 'bad_state', br: 'bad_state', pi: 'no_next_step', pd: 'no_next_step', pf: 'bad_state' });
  await row('close', (n) => call('POST', `/api/threads/${P(n)}/close`, { who: 'x' }), { md: 'bad_state', mb: 'bad_state', mf: 'bad_state', br: 'bad_state', pi: statusIs('done'), pd: statusIs('done'), pf: 'bad_state' });
  await row('finish', (n) => call('POST', `/api/threads/${P(n)}/finish`, { snapshot: 'sn' }), { md: statusIs('done'), mb: statusIs('done'), mf: statusIs('done'), br: statusIs('done'), pi: 'bad_state', pd: 'bad_state', pf: 'bad_state' });
  await row('PATCH status=building', (n) => call('PATCH', `/api/threads/${P(n)}`, { field: 'status', value: 'building' }), { md: 'status_has_own_door', mb: 'status_has_own_door', mf: statusIs('building'), br: 'status_has_own_door', pi: 'status_has_own_door', pd: 'status_has_own_door', pf: 'status_has_own_door' });
  for (const v of ['discussing', 'done', 'idea', 'doing', 'todo', 'xyz']) {
    await row(`PATCH status=${v}`, (n) => call('PATCH', `/api/threads/${P(n)}`, { field: 'status', value: v }), { md: 'status_has_own_door', mb: 'status_has_own_door', mf: 'status_has_own_door', br: 'status_has_own_door', pi: 'status_has_own_door', pd: 'status_has_own_door', pf: 'status_has_own_door' });
  }
  await row('/plan', (n) => call('POST', `/api/threads/${P(n)}/plan`, { items: ['p1', 'p2'] }), { md: ok200(), mb: ok200(), mf: ok200(), br: ok200(), pi: 'private_no_plan', pd: 'private_no_plan', pf: 'private_no_plan' });
  const ticked = ok200(async (r, n, l) => {
    const t = await get(n);
    eq(`${l} 勾上`, t.plan[0].done, true);
    eq(`${l} 证据行`, t.log.at(-1).what, '勾（证据：e1）');
  });
  await row('/log check+evidence', async (n, col) => {
    if (col === 'md') await call('POST', `/api/threads/${n}/plan`, { items: ['a'] });
    return call('POST', `/api/threads/${P(n)}/log`, { who: 'x', what: '勾', check: 1, evidence: 'e1' });
  }, { md: ticked, mb: ticked, mf: ticked, br: ticked, pi: 'private_no_plan', pd: 'private_no_plan', pf: 'private_no_plan' });
  await row('/log no_plan_change', (n) => call('POST', `/api/threads/${P(n)}/log`, { who: 'x', what: '记', no_plan_change: true }), { md: ok200(), mb: ok200(), mf: ok200(), br: ok200(), pi: ok200(), pd: ok200(), pf: ok200() });
  const asked = async (r, n, l) => eq(l, r.status, 201);
  await row('/asks（鼠令牌）', (n) => call('POST', `/api/threads/${P(n)}/asks`, { who: 'backend', text: 'q' }, { token: scoped }), { md: asked, mb: asked, mf: asked, br: asked, pi: 'private_no_asks', pd: 'private_no_asks', pf: 'private_no_asks' });
  const canAttach = ok200();
  await row('建单 --thread（不带 step）', (n) => call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', thread: n }), {
    md: (r, n, l) => { eq(`${l} 400`, r.status, 400); eq(`${l} 话里写先升格`, /先升格/.test(String(r.body?.error)), true); },
    mb: canAttach, mf: canAttach,
    br: (r, n, l) => { eq(`${l}（合同：不带 --step 等于挂主线）`, r.status, 200); },
    pi: (r, n, l) => eq(l, r.status, 400), pd: (r, n, l) => eq(l, r.status, 400), pf: (r, n, l) => eq(l, r.status, 400),
  });
  {
    const before = db.prepare('SELECT COUNT(*) n FROM work_orders').get().n;
    const n = await mk.md();
    await call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', thread: n });
    eq('挂不上连单一起不建', db.prepare('SELECT COUNT(*) n FROM work_orders').get().n, before);
    // 分支的主线还在讨论中
    const m = await mk.md();
    await call('POST', '/api/threads', { name: `${m}-b`, owner: O, kind: 'branch', parent: m });
    await call('POST', `/api/threads/${m}-b/plan`, { items: ['x'] });
    const r = await call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', thread: `${m}-b`, step: 1 });
    eq('分支挂单，主线讨论中（第 10 节第 6 条：也拒）', r.status, 400);
    if (r.status === 400) eq('话里写先升格', /先升格/.test(String(r.body?.error)), true);
    // 分支带 step
    const b = await mk.br();
    const parent = (await get(b)).parent;
    const made = await call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', thread: b, step: 2 });
    eq('分支带 step 200', made.status, 200);
    eq('work_orders.thread=主线', made.body.thread, parent);
    eq('分支那项 order_id', db.prepare('SELECT order_id o FROM thread_plan WHERE thread_name=? AND idx=2').get(b).o, made.body.id);
    // 分支主线归档
    const b2 = await mk.br();
    const par2 = (await get(b2)).parent;
    await call('POST', `/api/threads/${par2}/archive`, { why: 'x' });
    eq('分支的主线归档了拒', (await call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', thread: b2, step: 1 })).status, 400);
    // 活单项 + plan 改字
    const planRes = await call('POST', `/api/threads/${b}/plan`, { items: ['x'] });
    eq('分支活单项删除被拦', [planRes.status, err(planRes)], [400, 'plan_order_item_required']);
    eq('分支重字拒', err(await call('POST', `/api/threads/${b}/plan`, { items: ['x', 'x', 'y'] })), 'plan_duplicate');
    const mainDup = await mk.mb();
    eq('主线重字拒', err(await call('POST', `/api/threads/${mainDup}/plan`, { items: ['x', 'x'] })), 'plan_duplicate');
    eq('手勾活单项', err(await call('POST', `/api/threads/${b}/log`, { who: 'x', what: 'w', check: 2, evidence: 'e' })), 'step_follows_order');
    eq('uncheck 活单项', err(await call('POST', `/api/threads/${b}/plan/2/uncheck`, {})), 'step_follows_order');
  }

  // ---------- 手勾细节 ----------
  {
    const n = await mk.mb();
    const logs0 = (await get(n)).log.length;
    eq('need_evidence 缺', err(await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'w', check: 1 })), 'need_evidence');
    eq('need_evidence 空白', err(await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'w', check: 1, evidence: '  \n' })), 'need_evidence');
    const t = await get(n);
    eq('拒后日志没动', t.log.length, logs0); eq('拒后计划没动', t.plan[0].done, false);
    eq('裸 check（server 令牌）', [(await call('POST', `/api/threads/${n}/plan/1/check`, {})).status, err(await call('POST', `/api/threads/${n}/plan/1/check`, {}))], [400, 'use_log_check']);
    eq('裸 check（鼠令牌）', (await call('POST', `/api/threads/${n}/plan/1/check`, {}, { token: scoped })).status, 403);
    const nf = await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'w', check: 99, evidence: 'e' });
    note('check 不存在的项', nf.status, err(nf));
    const ev = await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'w', no_plan_change: true, evidence: 'e' });
    note('evidence 不带 check（服务器 400 bad_request）', ev.status, ev.body?.data?.log?.at(-1)?.what || err(ev));
    const unt = await call('POST', `/api/threads/${n}/plan/1/uncheck`, {});
    eq('uncheck 留着', unt.status, 200);
  }

  // ---------- hint，字逐字 ----------
  {
    const H = {
      newPublic: '这条线在讨论中。定下方案、写好计划后用 thread_promote 升格；每次聊完改「定到哪了」（thread_set next）。',
      newPrivate: '这一步要等什么吗（几点、外面的什么事）？要等就现在给它加个提醒，不然过后就忘了：到点叫你用 thread_watch；外面的事自己写个脚本放自己家，怎么写、什么时候跑你定。不用等就不加。',
      tick: '还有下一步吗？有就写（thread_set next）；没有就标完成（thread_done）。',
      close: '标完成了，这条线的盯梢会自己停。',
      log: '结论变了就改「定到哪了」：接手的鼠先读那一格。',
      promote: '升格了。有单的项开单时挂上（--thread <线> --step N）；没单的项做完用 thread_log 带 check 和 evidence 勾。',
      demote: '退回讨论中了，施工期的日志留着。定下新方案再升格。',
      lastMain: '这条线计划都做完了。结题（thread_finish，要快照）还是加下一项（thread_log 带 plan）？',
      lastBranch: '这条分支计划都做完了。分支不单独结题，主线结题时一起结；后面还有活就加一项。',
    };
    const a = uniq('h');
    const c1 = await call('POST', '/api/threads', { name: a, owner: O, project: 'app' });
    eq('hint 新建公共', c1.body.hint, H.newPublic);
    const c2 = await call('POST', '/api/threads', { name: uniq('hp'), owner: O, space: 'private', goal: 'g', next: 'n' });
    eq('hint 新建私有', c2.body.hint, H.newPrivate);
    const c3 = await call('POST', '/api/threads', { name: uniq('hb'), owner: O, kind: 'branch', parent: a });
    eq('hint 新建分支 null', c3.body.hint, null);
    eq('hint 写日志讨论中', (await call('POST', `/api/threads/${a}/log`, { who: 'x', what: 'w', no_plan_change: true })).body.hint, H.log);
    const pi = await mk.pi();
    eq('hint PATCH next 私有', (await call('PATCH', `/api/threads/${pi}`, { field: 'next', value: 'n2' })).body.hint, H.newPrivate);
    eq('hint start null', (await call('POST', `/api/threads/${pi}/start`, { who: 'x' })).body.hint, null);
    eq('hint tick', (await call('POST', `/api/threads/${pi}/tick`, { who: 'x' })).body.hint, H.tick);
    eq('hint close', (await call('POST', `/api/threads/${pi}/close`, { who: 'x' })).body.hint, H.close);
    const m = await mk.md();
    const prom = await call('POST', `/api/threads/${m}/promote`, { who: 'x', design_doc: 'd', plan_items: ['a'] });
    eq('hint promote', prom.body.hint, H.promote); eq('promote 回 ok', prom.body.ok, true);
    eq('hint 写日志施工中 null', (await call('POST', `/api/threads/${m}/log`, { who: 'x', what: 'w', no_plan_change: true })).body.hint, null);
    eq('hint 手勾最后一项·主线', (await call('POST', `/api/threads/${m}/log`, { who: 'x', what: 'w', check: 1, evidence: 'e' })).body.hint, H.lastMain);
    eq('hint demote', (await call('POST', `/api/threads/${m}/demote`, { who: 'x', why: 'w' })).body.hint, H.demote);
    const b = await mk.br();
    await call('POST', `/api/threads/${b}/plan`, { items: ['x'] });
    eq('hint 手勾最后一项·分支', (await call('POST', `/api/threads/${b}/log`, { who: 'x', what: 'w', check: 1, evidence: 'e' })).body.hint, H.lastBranch);
    // 讨论中手勾到满：第 10 节第 6 条「讨论中手勾到满不问结题」；服务器回 discussionHint
    const d = await mk.md();
    await call('POST', `/api/threads/${d}/plan`, { items: ['x', 'y'] });
    const dn = await call('POST', `/api/threads/${d}/log`, { who: 'x', what: 'w', check: 1, evidence: 'e' });
    eq('讨论中手勾没满 hint=写日志那句（对服务器）', dn.body.hint, H.log);
    const df = await call('POST', `/api/threads/${d}/log`, { who: 'x', what: 'w', check: 2, evidence: 'e' });
    eq('讨论中手勾到满 ⛔ 问结题', df.body.hint, H.log);
    // 完成的线手勾到满：服务器 finishHint 不问
    const f = await mk.mf();
    await call('POST', `/api/threads/${f}/plan`, { items: ['x'] });
    const ff = await call('POST', `/api/threads/${f}/log`, { who: 'x', what: 'w', check: 1, evidence: 'e' });
    eq('完成的线手勾到满 ⛔ 问结题（对服务器 finishHint）', ff.body.hint, null);
  }

  // ---------- PATCH space ----------
  {
    const flip = (n, v, o) => call('PATCH', `/api/threads/${P(n)}`, { field: 'space', value: v }, o);
    const a = await mk.md();
    const aFlip = await flip(a, 'private');
    let t = await get(a);
    eq('带项目的讨论中公共线翻私有 bad_state', [aFlip.status, err(aFlip), t.space, t.status, t.kind],
      [400, 'bad_state', 'public', 'discussing', 'main']);
    const i = await mk.pi();
    const iFlip = await flip(i, 'public'); t = await get(i);
    eq('idea→discussing', [iFlip.status, t.space, t.status, t.kind], [200, 'public', 'discussing', 'main']);
    eq('私有翻公共提示补项目', iFlip.body.hint,
      '这条线已经翻成公共线，但还没挂项目；用 thread_set 的 project 挂上，地图可以没有。');
    const c = await mk.pd();
    await flip(c, 'public'); t = await get(c);
    eq('doing→building', [t.space, t.status, t.kind], ['public', 'building', 'main']);
    await flip(c, 'private'); t = await get(c);
    eq('projectless building→doing', [t.space, t.status, t.kind], ['private', 'doing', '']);
    const e = await mk.mf();
    const eflip = await flip(e, 'private'); t = await get(e);
    eq('带项目的完成公共线翻私有 bad_state', [eflip.status, err(eflip), t.space, t.status, t.kind],
      [400, 'bad_state', 'public', 'done', 'main']);
    const pf = await mk.pf();
    eq('私有完成 翻出 bad_state', err(await flip(pf, 'public')), 'bad_state');
    // 拒：分支
    const b = await mk.br();
    eq('分支翻私有 bad_state', err(await flip(b, 'private')), 'bad_state');
    // 拒：主线下有没归档分支
    const m = await mk.md();
    await call('POST', '/api/threads', { name: `${m}-b`, owner: O, kind: 'branch', parent: m });
    eq('有分支 bad_state', err(await flip(m, 'private')), 'bad_state');
    // 拒：有 project / map_item
    const pj = await mk.md();
    db.prepare(`UPDATE threads SET project='pp' WHERE name=?`).run(pj);
    eq('有 project bad_state', err(await flip(pj, 'private')), 'bad_state');
    const mi = await mk.md();
    db.prepare(`UPDATE threads SET map_item=3 WHERE name=?`).run(mi);
    eq('有 map_item bad_state', err(await flip(mi, 'private')), 'bad_state');
    // 拒：有计划项
    const pl = await mk.md();
    await call('POST', `/api/threads/${pl}/plan`, { items: ['x'] });
    eq('有计划项 bad_state', err(await flip(pl, 'private')), 'bad_state');
    // 拒：有没收的待拍板
    const as = await mk.md();
    await call('POST', `/api/threads/${as}/asks`, { who: 'backend', text: 'q' }, { token: scoped });
    eq('有没收待拍板 bad_state', err(await flip(as, 'private')), 'bad_state');
    // 同 space 翻
    const sb = await mk.md();
    db.prepare(`UPDATE threads SET status='building', next='keep' WHERE name=?`).run(sb);
    const r1 = await flip(sb, 'public'); t = await get(sb);
    eq('公共·施工中 翻成 public 线不动（服务器：to===from 原样返回）', [r1.status, t.space, t.status, t.kind], [200, 'public', 'building', 'main']);
    const sbr = await mk.br();
    db.prepare(`DELETE FROM thread_plan WHERE thread_name=?`).run(sbr);
    const r2 = await flip(sbr, 'public'); t = await get(sbr);
    eq('分支 翻成 public 线不动', [r2.status, t.status, t.kind], [200, 'building', 'branch']);
    const spd = await mk.pd();
    const r3 = await flip(spd, 'private'); t = await get(spd);
    eq('私有·进行中 翻成 private 线不动', [r3.status, t.status], [200, 'doing']);
    // 不认识的字
    const bad = await flip(await mk.md(), 'weird');
    note('PATCH space=weird', bad.status, err(bad));
    const gongzuo = await flip(await mk.md(), '工作');
    note('PATCH space=工作', gongzuo.status, err(gongzuo));
    // 门（这张合同：谁能翻第 6 单）
    const other = ctx.scopedTokens.create('frontend');
    const pub = await call('POST', '/api/threads', {
      name: uniq('own'), owner: 'backend', project: 'app',
    });
    const notOwner = await flip(pub.body.data.name, 'private', { token: other });
    note('别的鼠翻别人的线（合同：这张不判）', notOwner.status, err(notOwner));
    const privName = await mk.pi();
    const readOther = await call('GET', `/api/threads/${privName}`, undefined, { token: other });
    note('别的鼠按名读私有线（合同：门第 6 单）', readOther.status, err(readOther));
    const allOther = await call('GET', '/api/threads?space=all&limit=200', undefined, { token: other });
    note('鼠令牌 ?space=all（合同 10：这张不分调用方）', allOther.status, err(allOther));
    const privOther = await call('GET', '/api/threads?space=private&limit=200', undefined, { token: other });
    note('别的鼠 ?space=private 条数（合同 10：这张不分调用方）', privOther.status, Array.isArray(privOther.body) ? privOther.body.length : privOther.body);
    // PATCH needs_human 在私有线上
    const pn = await mk.pi();
    // r2：这一发会把进程带崩（async 路由里抛错），挪到 r2-crash 单独真起，这里不打。
    const pm = await mk.pi();
    const mi2 = await call('PATCH', `/api/threads/${pm}`, { field: 'map_item', value: '1' });
    note('私有线 PATCH map_item', mi2.status, err(mi2));
  }

  // ---------- 范围 ----------
  {
    for (const [q, want] of [['', 200], ['?space=public', 200], ['?space=private', 200], ['?space=all', 200], ['?space=%E5%B7%A5%E4%BD%9C', 400], ['?space=xyz', 400], ['?space=', 400]]) {
      eq(`GET /api/threads${q}`, (await call('GET', `/api/threads${q}${q ? '&' : '?'}limit=200`)).status, want);
    }
    eq('裸读已收口', (await call('GET', '/api/threads')).status, 400);
    const pub = (await call('GET', '/api/threads?limit=200')).body.threads;
    eq('默认只公共', pub.every((x) => x.space === 'public'), true);
    const prv = (await call('GET', '/api/threads?space=private&limit=200')).body.threads;
    eq('private 只私有', prv.every((x) => x.space === 'private') && prv.length > 0, true);
    const all = (await call('GET', '/api/threads?space=all&limit=200')).body.threads;
    eq('all 两边都有', new Set(all.map((x) => x.space)).size, 2);
    note('private_no_asks 走 /api/asks?space=...');
    const asks = async (q) => { const r = await call('GET', `/api/asks${q}`, undefined, { token: scoped }); return [r.status, Array.isArray(r.body?.asks) ? r.body.asks.length : r.body]; };
    const nAll = await asks('?space=all'); const nPub = await asks('?space=public'); const nDef = await asks('');
    eq('asks public 有数', nPub[1] > 0, true); eq('asks 默认=public', nDef, nPub);
    eq('asks ?space=工作 回空', await asks('?space=%E5%B7%A5%E4%BD%9C'), [200, 0]);
    eq('asks ?space=private 回空', await asks('?space=private'), [200, 0]);
    note('asks all', JSON.stringify(nAll));
  }

  // ---------- 日志分阶段 ----------
  {
    const n = uniq('ph');
    await call('POST', '/api/threads', { name: n, owner: O, next: 'A', project: 'app' });
    await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'd1', no_plan_change: true });
    await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'd2', no_plan_change: true });
    let t = await get(n);
    eq('讨论中：log 全部', t.log.map((l) => l.what), ['d1', 'd2']);
    eq('讨论中：count 0', t.discussion_log_count, 0);
    eq('讨论中 phase', t.log.map((l) => l.phase), ['discussing', 'discussing']);
    // 老日志 phase 空（迁移来的）：用 SQL 插一条 phase='' 的
    db.prepare(`INSERT INTO thread_log (thread_name, who, what, phase) VALUES (?, 'x', 'old', '')`).run(n);
    await call('POST', `/api/threads/${n}/promote`, { who: 'x', design_doc: 'd', plan_items: ['a'] });
    await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'b1', no_plan_change: true });
    t = await get(n);
    eq('施工中：log', t.log.map((l) => [l.what, l.phase]), [['old', ''], ['升格为施工中：方案 d', 'building'], ['b1', 'building']]);
    eq('施工中：count', t.discussion_log_count, 2);
    eq('施工中：settled', t.settled, 'A');
    eq('施工中：design_doc', t.design_doc, 'd');
    eq('不带 discussion 没有 discussion_log', 'discussion_log' in t, false);
    const td = await get(n, '?discussion=1');
    eq('?discussion=1', td.discussion_log.map((l) => l.what), ['d1', 'd2']);
    const list = (await call('GET', `/api/threads?thread=${encodeURIComponent(n)}`)).body.threads[0];
    eq('列表不带日志和折叠数', [Object.hasOwn(list, 'log'), Object.hasOwn(list, 'discussion_log_count')], [false, false]);
    await call('POST', `/api/threads/${n}/demote`, { who: 'x', why: 'w' });
    t = await get(n);
    eq('退回行 phase', t.log.at(-1).phase, 'discussing');
    eq('退回后 count 0、log 全部', [t.discussion_log_count, t.log.length], [0, 6]);
    note('discussion_log 每行带不带 phase', 'phase' in td.discussion_log[0]);
  }

  // ---------- 计划算法 ----------
  {
    const order = (thread, step) => call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', thread, step });
    const place = (id, status, timeline) => { db.prepare('UPDATE work_orders SET status=? WHERE id=?').run(status, id); if (timeline) db.prepare('UPDATE work_orders SET timeline=? WHERE id=?').run(JSON.stringify(timeline), id); };
    for (const [label, mkLine] of [['主线', mk.mb], ['分支', mk.br]]) {
      const n = await mkLine();
      const o = (await order(n, 1)).body.id;
      eq(`${label} 未落地`, (await get(n)).plan[0].done, false);
      place(o, 'pending_restart');
      eq(`${label} pending_restart 算做完、done 栏 0`, [(await get(n)).plan[0].done, db.prepare('SELECT done d FROM thread_plan WHERE thread_name=? AND idx=1').get(n).d], [true, 0]);
      place(o, 'accepted');
      eq(`${label} accepted 未合`, (await get(n)).plan[0].done, false);
      place(o, 'closed', [{ from: 'pending_restart', status: 'closed' }]);
      eq(`${label} 正常关`, (await get(n)).plan[0].done, true);
      place(o, 'closed', [{ from: 'in_progress', status: 'closed', cancelled: true }]);
      eq(`${label} 作废算没挂`, (await get(n)).plan[0].done, false);
      const tick = await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'w', check: 1, evidence: 'e' });
      eq(`${label} 作废后手勾 200`, tick.status, 200);
      eq(`${label} 作废后手勾算做完`, (await get(n)).plan[0].done, true);
      place(o, 'closed', [{ from: 'in_progress', status: 'closed', cancelled: true }, { from: 'closed', status: 'in_progress' }, { from: 'auditing', status: 'closed' }]);
      db.prepare('UPDATE thread_plan SET done=0 WHERE thread_name=? AND idx=1').run(n);
      eq(`${label} 先作废后正常关（取最后一条）`, (await get(n)).plan[0].done, true);
      place(o, 'closed', [{ from: 'auditing', status: 'closed' }, { from: 'closed', status: 'in_progress' }, { from: 'in_progress', status: 'closed', cancelled: true }]);
      eq(`${label} 先正常后作废（取最后一条）`, (await get(n)).plan[0].done, false);
      place(o, 'closed', []);
      eq(`${label} 关了找不到关单那一跳`, (await get(n)).plan[0].done, false);
      eq(`${label} 关了找不到：手勾拒（服务器也拒）`, err(await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'w', check: 1, evidence: 'e' })), 'step_follows_order');
      db.prepare(`UPDATE thread_plan SET order_id='GHOST-1', done=0 WHERE thread_name=? AND idx=2`).run(n);
      const ghostT = (await get(n)).plan[1];
      eq(`${label} 单不存在算没挂（看手勾）`, [ghostT.done, ghostT.order], [false, 'GHOST-1']);
      const ghostTick = await call('POST', `/api/threads/${n}/log`, { who: 'x', what: 'w', check: 2, evidence: 'e' });
      eq(`${label} 单不存在手勾算做完`, [ghostTick.status, (await get(n)).plan[1].done], [200, true]);
      const fromList = (await call('GET', `/api/threads?thread=${encodeURIComponent(n)}`)).body.threads[0].progress;
      eq(`${label} 列表和详情 progress 同一个数`, fromList, (await get(n)).progress);
    }
    // 地图树
    const proj = await call('POST', '/api/projects', { name: 'pmap', id: 'pmap' });
    note('POST /api/projects', proj.status, JSON.stringify(proj.body).slice(0, 120));
    const pid = proj.body?.id || proj.body?.data?.id;
    if (pid) {
      const mapItem = await call('POST', '/api/maps', { project: pid, text: 'leaf' });
      note('POST /api/map-items', mapItem.status, JSON.stringify(mapItem.body).slice(0, 120));
      const itemId = mapItem.body?.id || mapItem.body?.data?.id;
      const m = uniq('mapline');
      await call('POST', '/api/threads', { name: m, owner: O, project: 'app' });
      const pr = await call('POST', `/api/threads/${m}/promote`, { who: 'x', project: pid, map_item: itemId, plan_items: ['a', 'b'] });
      eq('promote project+map_item', [pr.status, pr.body?.data?.project, pr.body?.data?.map_item], [200, pid, itemId]);
      const o1 = await call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', project_id: pid, thread: m, step: 1 });
      db.prepare('UPDATE work_orders SET status=? WHERE id=?').run('pending_restart', o1.body.id);
      const tree = await call('GET', `/api/maps/${pid}?parent=${itemId}`);
      const flat = JSON.stringify(tree.body);
      const prog = (await get(m)).progress;
      eq('地图树 progress 和详情一个数', flat.includes(JSON.stringify(prog).slice(1, -1)) || flat.includes(`"done":${prog.done}`), true);
      note('地图树片段', flat.slice(0, 300));
      // 带分支 promote
      const m2 = uniq('promo-br');
      await call('POST', '/api/threads', { name: m2, owner: O, project: 'app' });
      await call('POST', '/api/threads', { name: `${m2}-b`, owner: O, kind: 'branch', parent: m2 });
      await call('POST', '/api/threads', { name: `${m2}-c`, owner: O, kind: 'branch', parent: m2 });
      await call('POST', `/api/threads/${m2}-c/archive`, { why: 'x' });
      const pr2 = await call('POST', `/api/threads/${m2}/promote`, { who: 'x', project: pid, map_item: itemId, plan_items: ['a'] });
      eq('promote 分支项目跟', (await get(`${m2}-b`)).project, pid);
      note('promote 归档的分支项目（服务器：含归档的也改）', JSON.stringify((await get(`${m2}-c`)).project), pr2.status);
    }
  }

  // ---------- 叫主人 ----------
  {
    const reset = () => { mentions.length = 0; };
    const logCheck = (n, i, who) => call('POST', `/api/threads/${n}/log`, { who, what: 'w', check: i, evidence: 'e' });
    let n = await mk.mb(); // owner=backend, plan a,b
    await logCheck(n, 1, 'frontend'); reset();
    const r1 = await logCheck(n, 2, 'frontend');
    eq('别人手勾最后一项叫一次', mentions.length, 1);
    eq('hint 照带', !!r1.body.hint, true);
    eq('to=[owner]', mentions[0]?.to, ['backend']);
    eq('没有 orderRef', mentions[0]?.orderRef, undefined);
    eq('正文', mentions[0]?.content, `@backend 线「${n}」的计划都做完了。结题（finish，要快照）还是加下一项？`);
    await call('POST', `/api/threads/${n}/plan/2/uncheck`, {}); reset();
    await logCheck(n, 2, 'frontend');
    eq('uncheck 再勾回算假变真再叫', mentions.length, 1);
    reset();
    await logCheck(n, 2, 'frontend');
    eq('已经满了再勾一次不叫', mentions.length, 0);
    n = await mk.mb(); await logCheck(n, 1, 'backend'); reset();
    const self = await logCheck(n, 2, 'backend');
    eq('自己勾不叫', mentions.length, 0); eq('自己勾 hint 照带', !!self.body.hint, true);
    // 分支做满不叫
    const b = await mk.br(); await logCheck(b, 1, 'frontend'); reset();
    await logCheck(b, 2, 'frontend');
    eq('分支做满不叫', mentions.length, 0);
    // 讨论中做满不叫
    const d = await mk.md(); await call('POST', `/api/threads/${d}/plan`, { items: ['a'] }); reset();
    await logCheck(d, 1, 'frontend');
    eq('讨论中做满不叫', mentions.length, 0);
    // 单落地
    const orderOn = async (thread, step) => (await call('POST', '/api/orders', { title: 't', assignee: 'backend', repo: 'server', actor: 'human', thread, step })).body.id;
    const place = (id, status) => db.prepare('UPDATE work_orders SET status=? WHERE id=?').run(status, id);
    const trans = (id, to, actor, extra = {}) => call('POST', `/api/orders/${id}/transition`, { to_status: to, actor, audit_revision: 0, ...extra });
    let m = await mk.mb();
    await logCheck(m, 1, 'frontend');
    let oid = await orderOn(m, 2);
    place(oid, 'accepted'); reset();
    let t1 = await trans(oid, 'pending_restart', 'auditor');
    eq('accepted→pending_restart 200', t1.status, 200);
    eq('最后一张单 pending_restart 叫一次', mentions.length, 1);
    eq('落地这条没有 orderRef', mentions[0]?.orderRef, undefined);
    reset();
    let t2 = await trans(oid, 'closed', 'human');
    note('pending_restart→closed', t2.status, t2.status === 200 ? '' : JSON.stringify(t2.body));
    eq('pending_restart→closed 不叫第二遍', mentions.length, 0);
    // 走 /api/orders/restart-close 那条（批量 closed）不经过 planDone
    // accepted→closed
    m = await mk.mb(); await logCheck(m, 1, 'frontend');
    oid = (await call('POST', '/api/orders', { title: 't', assignee: 'frontend', repo: 'app', actor: 'human', thread: m, step: 2 })).body.id;
    place(oid, 'auditing'); reset();
    let t3 = await trans(oid, 'accepted', 'auditor');
    eq('auditing→accepted 200', t3.status, 200);
    eq('accepted 未合不叫', mentions.length, 0);
    reset();
    let t4 = await trans(oid, 'closed', 'auditor');
    eq('accepted→closed 200', t4.status, 200);
    eq('accepted→closed 落地叫一次', mentions.length, 1);
    // 作废关单不叫
    m = await mk.mb(); await logCheck(m, 1, 'frontend');
    oid = await orderOn(m, 2); place(oid, 'in_progress'); reset();
    const cancel = await trans(oid, 'closed', 'human', { comment: '不做了', cancelled: true });
    note('作废关', cancel.status, cancel.status === 200 ? '' : JSON.stringify(cancel.body));
    eq('作废关单不叫', mentions.length, 0);
    // 主线已满，又有一张没 step 的单落地
    m = await mk.mb(); await logCheck(m, 1, 'frontend'); await logCheck(m, 2, 'frontend');
    oid = await orderOn(m); place(oid, 'accepted'); reset();
    eq('没挂 step 的单合好', (await trans(oid, 'pending_restart', 'auditor')).status, 200);
    eq('主线已经满了，没挂 step 的单落地，不是假变真，不叫', mentions.length, 0);
    // 分支挂单落地（work_orders.thread=主线），主线已满
    const b2 = await mk.br();
    const par = (await get(b2)).parent;
    await logCheck(par, 1, 'frontend'); await logCheck(par, 2, 'frontend');
    oid = await orderOn(b2, 1); place(oid, 'accepted'); reset();
    eq('分支的单合好', (await trans(oid, 'pending_restart', 'auditor')).status, 200);
    eq('分支那项的单落地，主线早满，不叫', mentions.length, 0);
    // 不相关 transition：主线满着，单只是被驳回等，已经落地的再动
    m = await mk.mb(); await logCheck(m, 1, 'frontend');
    oid = await orderOn(m, 2); place(oid, 'accepted');
    eq('重开前的单合好', (await trans(oid, 'pending_restart', 'auditor')).status, 200);
    reset();
    const reopen = await trans(oid, 'in_progress', 'human');
    note('pending_restart→in_progress', reopen.status);
    eq('退回去不叫', mentions.length, 0);
    place(oid, 'accepted'); reset();
    eq('重开后的单合好', (await trans(oid, 'pending_restart', 'auditor')).status, 200);
    eq('再落地，假变真，再叫', mentions.length, 1);
    // 线完成/归档不叫
    m = await mk.mb(); await logCheck(m, 1, 'frontend');
    oid = await orderOn(m, 2); place(oid, 'accepted');
    await call('POST', `/api/threads/${m}/finish`, { snapshot: 's' }); reset();
    eq('完成线的单合好', (await trans(oid, 'pending_restart', 'auditor')).status, 200);
    eq('线完成了不叫', mentions.length, 0);
    m = await mk.mb(); await logCheck(m, 1, 'frontend');
    oid = await orderOn(m, 2); place(oid, 'accepted');
    await call('POST', `/api/threads/${m}/archive`, { why: 's' }); reset();
    eq('归档线的单合好', (await trans(oid, 'pending_restart', 'auditor')).status, 200);
    eq('线归档了不叫', mentions.length, 0);
    // 叫人抛错跃迁照成
    m = await mk.mb(); await logCheck(m, 1, 'frontend');
    oid = await orderOn(m, 2); place(oid, 'accepted');
    const boom = () => { throw new Error('叫人炸了'); };
    bus.on('group:dispatch_mentions', boom);
    const t5 = await trans(oid, 'pending_restart', 'auditor');
    bus.off('group:dispatch_mentions', boom);
    eq('叫人抛错跃迁照成', [t5.status, t5.body?.status], [200, 'pending_restart']);
    // 手勾叫人抛错
    m = await mk.mb(); await logCheck(m, 1, 'frontend');
    bus.on('group:dispatch_mentions', boom);
    const t6 = await logCheck(m, 2, 'frontend');
    bus.off('group:dispatch_mentions', boom);
    eq('叫人抛错手勾照成', t6.status, 200);
    eq('手勾落了', (await get(m)).plan[1].done, true);
  }

  // ---------- 穿真鉴权 ----------
  {
    const a = await mk.md();
    for (const [action, b, col] of [['promote', { design_doc: 'd', plan_items: ['a'] }, a]]) {
      const denied = await call('POST', `/api/threads/${col}/${action}`, { who: 'frontend', ...b }, { token: scoped });
      eq(`${action} 鼠令牌 who 写别人 403`, denied.status, 403);
      const okk = await call('POST', `/api/threads/${col}/${action}`, { who: 'backend', ...b }, { token: scoped });
      eq(`${action} 鼠令牌 who 自己 200`, okk.status, 200);
      eq(`${action} who 落日志`, okk.body.data.log.at(-1).who, 'backend');
    }
    const m = await mk.mb();
    eq('demote 鼠令牌过得了', (await call('POST', `/api/threads/${m}/demote`, { why: 'w' }, { token: scoped })).status, 200);
    const p = await mk.pi();
    for (const act of ['start', 'tick', 'close']) {
      const r = await call('POST', `/api/threads/${p}/${act}`, {}, { token: scoped });
      eq(`${act} 鼠令牌过得了`, r.status, 200);
    }
    const p2 = await mk.pi();
    eq('start who 写别人 403', (await call('POST', `/api/threads/${p2}/start`, { who: 'frontend' }, { token: scoped })).status, 403);
  }

  console.log(`\n通过 ${pass}，不对 ${fails.length}`);
  console.log(fails.map((f) => `  - ${f}`).join('\n'));
  assert.deepEqual(fails, [], `${fails.length} cells disagreed: ${fails.join(' | ')}`);
});
