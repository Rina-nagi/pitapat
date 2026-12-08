// 预览地址（POST /api/preview 要地址、GET /preview/<id> 打开）的端到端测试。
const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { build } = require('../src/server');
const PreviewLinks = require('../src/lib/preview-links');
const perms = require('./permission-fixture');

const TOKEN = 'preview-test-token';

async function boot(t, { previews, agents } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-preview-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }));
  fs.chmodSync(tokenFile, 0o600);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [] }));
  // 工位在数据根外面（数据目录整个受保护）；html 文件放工位里
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-preview-ws-'));
  cleanupDirs.push(workRoot);
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    workspaces: [{ id: 'one', displayName: 'One', workDir: workRoot }],
  };
  const ctx = build({ config, agents: agents || [], roster: agents || [], agentsFile }, previews ? { previews } : {});
  const server = http.createServer(ctx.app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    // 后台起了一身资源（定时器、日志本、库），不关干净进程退不出去
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    if (ctx.browserMcp) ctx.browserMcp.destroy();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    if (ctx.browserClient) ctx.browserClient.destroy();
    ctx.lifetick.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, { token = TOKEN } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 预览打开的原文不是 json */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  return { call, base, dir, workRoot };
}

const EXPECTED_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

test('preview: issue an address, open it without any token, get the bytes under its own CSP', async (t) => {
  const { call, workRoot } = await boot(t);
  fs.writeFileSync(path.join(workRoot, 'page.html'), '<!doctype html><title>preview</title><script>window.x = 1;</' + 'script>');

  // 不带令牌要地址 → 401
  assert.equal((await call('POST', '/api/preview', { location: 'workspace:one', path: 'page.html' }, { token: null })).status, 401);

  const issued = await call('POST', '/api/preview', { location: 'workspace:one', path: 'page.html' });
  assert.equal(issued.status, 200);
  assert.match(issued.body.url, /^\/preview\/[0-9a-f]{32}$/);
  const expiresInMs = Date.parse(issued.body.expiresAt) - Date.now();
  assert.ok(expiresInMs > 9 * 60 * 1000 && expiresInMs <= 10 * 60 * 1000, `expires in about ten minutes: ${issued.body.expiresAt}`);

  // 打开：不带令牌，回原文，头是合同那一份（逐字）
  const opened = await call('GET', issued.body.url, undefined, { token: null });
  assert.equal(opened.status, 200);
  assert.ok(opened.text.includes('<title>preview</title>'));
  assert.equal(opened.headers.get('content-security-policy'), EXPECTED_CSP);
  assert.equal(opened.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  assert.equal(opened.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(opened.headers.get('content-type'), 'text/html; charset=utf-8');

  // 可以反复打开
  assert.equal((await call('GET', issued.body.url, undefined, { token: null })).status, 200);
});

test('preview: expired or unknown ids 404 with plain text and no paths', async (t) => {
  let nowMs = Date.parse('2026-10-20T12:00:00.000Z');
  const previews = new PreviewLinks({ now: () => nowMs });
  const { call, workRoot, dir } = await boot(t, { previews });
  fs.writeFileSync(path.join(workRoot, 'page.html'), '<!doctype html>');

  const issued = await call('POST', '/api/preview', { location: 'workspace:one', path: 'page.html' });
  assert.equal(issued.status, 200);
  assert.equal((await call('GET', issued.body.url, undefined, { token: null })).status, 200);

  // 假时钟拨过十分钟 → 404
  nowMs += 10 * 60 * 1000 + 1;
  const expired = await call('GET', issued.body.url, undefined, { token: null });
  assert.equal(expired.status, 404);
  assert.equal(expired.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.ok(!expired.text.includes(dir) && !expired.text.includes(workRoot), `404 must not carry paths: ${expired.text}`);

  // 不认识的 id → 404，同样不带路径
  const unknown = await call('GET', '/preview/ffffffffffffffffffffffffffffffff', undefined, { token: null });
  assert.equal(unknown.status, 404);
  assert.ok(!unknown.text.includes(dir), `unknown id 404 must not carry paths: ${unknown.text}`);
});

test('preview: only html files get addresses; protected, missing, and oversized files are refused at issue time', async (t) => {
  const { call, workRoot, dir } = await boot(t);
  fs.writeFileSync(path.join(workRoot, 'notes.txt'), 'not html');

  // 不是 html → 415，不发地址
  const notHtml = await call('POST', '/api/preview', { location: 'workspace:one', path: 'notes.txt' });
  assert.equal(notHtml.status, 415);
  assert.equal(notHtml.body.code, 'not_html');

  // 后台自己的秘密（数据目录里的库）→ 403，不发地址
  const secret = await call('POST', '/api/preview', { location: process.platform === 'win32' ? `disk:${path.parse(dir).root[0].toUpperCase()}` : 'disk', path: path.relative(path.parse(dir).root, path.join(dir, 'test.db')) });
  assert.equal(secret.status, 403);
  assert.equal(secret.body.code, 'protected_path');

  // 不存在 → 404，不发地址
  const missing = await call('POST', '/api/preview', { location: 'workspace:one', path: 'missing.html' });
  assert.equal(missing.status, 404);

  // 超 20 MB → 413，不发地址（本单定的：要地址时就拦住）
  const limit = 20 * 1024 * 1024;
  fs.writeFileSync(path.join(workRoot, 'huge.html'), Buffer.alloc(limit + 1, 0x61));
  const huge = await call('POST', '/api/preview', { location: 'workspace:one', path: 'huge.html' });
  assert.equal(huge.status, 413);
  assert.equal(huge.body.code, 'too_large');
});

test('preview: a file swapped to a protected symlink after issue cannot be opened', async (t) => {
  const { call, workRoot, dir } = await boot(t);
  const target = path.join(workRoot, 'mutable.html');
  fs.writeFileSync(target, '<!doctype html>legit at issue time');
  const issued = await call('POST', '/api/preview', { location: 'workspace:one', path: 'mutable.html' });
  assert.equal(issued.status, 200);

  // 发地址以后，文件被换成指向后台秘密（数据目录里的库）的软链 → 打开重新核，404
  fs.rmSync(target);
  fs.symlinkSync(path.join(dir, 'test.db'), target);
  const opened = await call('GET', issued.body.url, undefined, { token: null });
  assert.equal(opened.status, 404);
  assert.ok(!opened.text.includes(dir), `swap-to-protected 404 must not carry paths: ${opened.text}`);
});

test('preview: phone keys can issue addresses too', async (t) => {
  const { call, workRoot } = await boot(t);
  fs.writeFileSync(path.join(workRoot, 'phone-page.html'), '<!doctype html>from the phone');
  // 桌面令牌造配对码 → 手机配对拿手机钥匙 → 手机钥匙要地址
  const code = (await call('POST', '/api/phone/codes')).body.code;
  const paired = await call('POST', '/api/phone/pair', { code, name: '测试手机' }, { token: null });
  assert.equal(paired.status, 200, JSON.stringify(paired.body));
  const phoneToken = paired.body.token;

  const issued = await call('POST', '/api/v1/preview', { location: 'workspace:one', path: 'phone-page.html' }, { token: phoneToken });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.match(issued.body.url, /^\/preview\/[0-9a-f]{32}$/);
  const opened = await call('GET', issued.body.url, undefined, { token: null });
  assert.equal(opened.status, 200);
  assert.ok(opened.text.includes('from the phone'));
});

test('preview: an unreadable html file is refused at issue time, not after the address is out', async (t) => {
  const { call, workRoot } = await boot(t);
  const locked = path.join(workRoot, 'locked.html');
  fs.writeFileSync(locked, '<!doctype html>');
  perms.restrict(locked, 0o000);
  try {
    const issued = await call('POST', '/api/preview', { location: 'workspace:one', path: 'locked.html' });
    assert.equal(issued.status, 403);
    assert.equal(issued.body.code, 'permission_denied');
    assert.ok(!JSON.stringify(issued.body).includes(workRoot), 'refusal must not carry server paths');
  } finally {
    perms.allow(locked, 0o600);
  }
});

test('preview links sweep expired entries when a new one is created, without waiting for old ids to be revisited', () => {
  let nowMs = Date.parse('2026-10-20T12:00:00.000Z');
  const previews = new PreviewLinks({ now: () => nowMs });
  const a = previews.create({ location: 'workspace:one', path: 'a.html' });
  const b = previews.create({ location: 'workspace:one', path: 'b.html' });
  assert.equal(previews.entries.size, 2);
  // 时钟拨过有效期，旧 id 从此没人再点
  nowMs += PreviewLinks.TTL_MS + 1;
  const c = previews.create({ location: 'workspace:one', path: 'c.html' });
  assert.equal(previews.entries.size, 1, 'expired entries are swept at create time, not on revisit');
  assert.equal(previews.get(a.id), null);
  assert.equal(previews.get(b.id), null);
  assert.ok(previews.get(c.id), 'the fresh one still opens');
});

test('preview: upload locations read attachments and issue previews through the real server', async (t) => {
  const winDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-preview-win-'));
  cleanupDirs.push(winDir);
  const { call, dir } = await boot(t, { agents: [{ id: 'win', transport: 'local', workDir: winDir }] });
  // 窗口附件：md + html（html 里一段小脚本当标记）
  fs.mkdirSync(path.join(winDir, '.mousecrew', 'uploads', 'win', 'b1'), { recursive: true });
  fs.writeFileSync(path.join(winDir, '.mousecrew', 'uploads', 'win', 'b1', 'note.md'), '# 只有它有的一句');
  const marker = 'window.__pet = 42;';
  fs.writeFileSync(path.join(winDir, '.mousecrew', 'uploads', 'win', 'b1', 'page.html'), `<!doctype html><script>${marker}</` + 'script>');
  const absHtml = path.join(fs.realpathSync(winDir), '.mousecrew', 'uploads', 'win', 'b1', 'page.html');
  const absMd = path.join(fs.realpathSync(winDir), '.mousecrew', 'uploads', 'win', 'b1', 'note.md');
  // 群附件
  fs.mkdirSync(path.join(dir, '.mousecrew', 'uploads', 'group', 'gb'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.mousecrew', 'uploads', 'group', 'gb', 'g.md'), '群附件那句');
  const absGroup = path.join(fs.realpathSync(dir), '.mousecrew', 'uploads', 'group', 'gb', 'g.md');

  // 窗口附件 md：绝对路径与相对路径读出同一份
  const md = await call('GET', `/api/files/file?location=upload:win&path=${encodeURIComponent(absMd)}`);
  assert.equal(md.status, 200);
  assert.equal(md.body.content, '# 只有它有的一句');
  assert.equal(md.body.location, 'upload:win');
  const mdRel = await call('GET', `/api/files/file?location=upload:win&path=${encodeURIComponent('b1/note.md')}`);
  assert.equal(mdRel.body.content, '# 只有它有的一句');
  // 群附件 md
  const group = await call('GET', `/api/files/file?location=upload:group&path=${encodeURIComponent(absGroup)}`);
  assert.equal(group.status, 200);
  assert.equal(group.body.content, '群附件那句');
  // HTML 附件出预览地址，打开回原文 + 那份 CSP（逐字）
  const issued = await call('POST', '/api/preview', { location: 'upload:win', path: absHtml });
  assert.equal(issued.status, 200);
  const opened = await call('GET', issued.body.url, undefined, { token: null });
  assert.equal(opened.status, 200);
  assert.ok(opened.text.includes(marker));
  assert.equal(opened.headers.get('content-security-policy'), EXPECTED_CSP);
  assert.equal((await call('POST', '/api/preview', { location: 'upload:win', path: 'b1/page.html' })).status, 200);
  // 拒：`..` 爬出、数据目录里的令牌绝对路径（upload:win 与 upload:group 都拒），回包不泄路径
  const tokenAbs = path.join(dir, 'auth.json');
  const traversal = await call('GET', `/api/files/file?location=upload:win&path=${encodeURIComponent('../../../auth.json')}`);
  assert.equal(traversal.status, 403);
  assert.ok(!traversal.text.includes(dir), `refusal must not leak paths: ${traversal.text}`);
  for (const location of ['upload:win', 'upload:group']) {
    const refused = await call('GET', `/api/files/file?location=${location}&path=${encodeURIComponent(tokenAbs)}`);
    assert.equal(refused.status, 403, `${location} must refuse the token file`);
    assert.ok(!refused.text.includes(tokenAbs), `${location} refusal must not leak the token path: ${refused.text}`);
  }
  // 不归这台后台管的窗口 id → 位置不存在
  assert.equal((await call('GET', '/api/files/file?location=upload:nope&path=x.md')).status, 404);
});

test('preview: upload locations follow windows created, renamed and archived at runtime', async (t) => {
  const { call, workRoot } = await boot(t);
  // 运行时新建窗口（走真实路由；workDir 继承工位根）
  const created = await call('POST', '/api/workspaces/one/windows', { displayName: 'Late', runner: 'claude' });
  assert.equal(created.status, 201);
  const winId = created.body.id;
  // 在新窗口的附件根落 md + html（和读取口同一棵树的形状）
  fs.mkdirSync(path.join(workRoot, '.mousecrew', 'uploads', winId, 'b1'), { recursive: true });
  fs.writeFileSync(path.join(workRoot, '.mousecrew', 'uploads', winId, 'b1', 'late.md'), 'late-window-md');
  fs.writeFileSync(path.join(workRoot, '.mousecrew', 'uploads', winId, 'b1', 'late.html'), '<!doctype html><p>dynamic-roster-evidence</p>');
  const absMd = path.join(fs.realpathSync(workRoot), '.mousecrew', 'uploads', winId, 'b1', 'late.md');
  const absHtml = path.join(fs.realpathSync(workRoot), '.mousecrew', 'uploads', winId, 'b1', 'late.html');
  // 旧附件口能读（对照）
  assert.equal((await call('GET', `/api/agent/${winId}/attachment?path=${encodeURIComponent(absMd)}`)).status, 200);
  // 新文件口也能读（修复点：启动时花名册没有它，活名册有）
  const viaFiles = await call('GET', `/api/files/file?location=upload:${winId}&path=${encodeURIComponent(absMd)}`);
  assert.equal(viaFiles.status, 200);
  assert.equal(viaFiles.body.content, 'late-window-md');
  // 预览口也能出地址、打开回原文
  const issued = await call('POST', '/api/preview', { location: `upload:${winId}`, path: absHtml });
  assert.equal(issued.status, 200);
  const opened = await call('GET', issued.body.url, undefined, { token: null });
  assert.ok(opened.text.includes('dynamic-roster-evidence'));
  // 配置变化（改名）→ 同一个 id 照样读（workDir 没动）
  assert.equal((await call('PATCH', `/api/agents/${winId}`, { displayName: 'Later' })).status, 200);
  assert.equal((await call('GET', `/api/files/file?location=upload:${winId}&path=${encodeURIComponent(absMd)}`)).status, 200);
  // 归档 → 位置不存在（和旧口一致：manager 里没有就是位置不存在）
  const archived = await call('POST', `/api/agents/${winId}/archive`);
  assert.ok([200, 204].includes(archived.status), `archive: ${archived.status} ${archived.text}`);
  const gone = await call('GET', `/api/files/file?location=upload:${winId}&path=${encodeURIComponent(absMd)}`);
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, 'location_not_found');
});

test('preview: navigation prefix preserves every original byte, doctype, encoding and security header', async t => {
  const { call, base, workRoot } = await boot(t);
  const encode = (text, encoding) => {
    const bytes = Buffer.from(text, encoding === 'utf16be' ? 'utf16le' : encoding);
    return encoding === 'utf16be' ? bytes.swap16() : bytes;
  };
  const cases = [
    { name: 'doctype', encoding: 'utf8', prefix: '<!doctype html>', body: '<title>原文</title>' },
    { name: 'bare', encoding: 'utf8', prefix: '', body: '<p>without doctype</p>' },
    { name: 'empty', encoding: 'utf8', prefix: '', body: '' },
    { name: 'latin1', encoding: 'latin1', prefix: '<!DOCTYPE HTML>', body: '<p>caf\u00e9\u00ff</p>' },
    { name: 'comments', encoding: 'utf8', prefix: '\n<!--lead--><!DOCTYPE HTML PUBLIC "legacy>id" "">', body: '<p>after quoted doctype</p>' },
    { name: 'xml', encoding: 'utf8', prefix: '<?xml version="1.0"?><!doctype html>', body: '<p>after XML declaration</p>' },
    { name: 'empty-comment', encoding: 'utf8', prefix: '<!--><!---><!doctype html>', body: '<p>after empty comments</p>' },
    { name: 'bang-comment', encoding: 'utf8', prefix: '<!--lead--!><!doctype html>', body: '<p>after comment end bang</p>' },
    { name: 'declaration', encoding: 'utf8', prefix: '<!legacy><!doctype html>', body: '<p>after bogus declaration</p>' },
    { name: 'utf8bom', encoding: 'utf8', bom: [0xef, 0xbb, 0xbf], prefix: '<!doctype html>', body: '<p>字节</p>' },
    { name: 'utf16le', encoding: 'utf16le', bom: [0xff, 0xfe], prefix: '<!doctype html>', body: '<p>字节</p>' },
    { name: 'utf16be', encoding: 'utf16be', bom: [0xfe, 0xff], prefix: '<!doctype html>', body: '<p>字节</p>' },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const prefix = Buffer.concat([Buffer.from(item.bom || []), encode(item.prefix, item.encoding)]);
    const original = Buffer.concat([prefix, encode(item.body, item.encoding)]);
    const file = path.join(workRoot, item.name + '.html');
    fs.writeFileSync(file, original);
    const issued = await call('POST', '/api/preview', { location: 'workspace:one', path: item.name + '.html' });
    assert.equal(issued.status, 200);
    const opened = await fetch(base + issued.body.url);
    assert.equal(opened.status, 200);
    const output = Buffer.from(await opened.arrayBuffer());
    const endTag = encode('</script>', item.encoding), end = output.indexOf(endTag, prefix.length);
    assert.ok(end >= prefix.length, 'the injected script must precede the original body');
    assert.deepEqual(output.subarray(0, prefix.length), prefix, 'doctype and BOM must remain ahead of the script');
    const script = output.subarray(prefix.length, end + endTag.length);
    const code = item.encoding === 'utf16be' ? Buffer.from(script).swap16().toString('utf16le') : script.toString(item.encoding);
    assert.match(code, /^<script data-preview-navigation>/);
    assert.match(code, /location\.replace/);
    assert.match(code, /history\.pushState/);
    assert.deepEqual(Buffer.concat([output.subarray(0, prefix.length), output.subarray(end + endTag.length)]), original);
    assert.deepEqual(fs.readFileSync(file), original, 'the stored HTML must never be rewritten');
    for (const [header, expected] of Object.entries({ 'content-security-policy': EXPECTED_CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-type': 'text/html; charset=utf-8' })) assert.equal(opened.headers.get(header), expected);
  });
});
