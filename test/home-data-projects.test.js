'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ProjectDocuments = require('../src/lib/project-documents');
const { createHomeProject } = require('../src/lib/home-data-shape');
const { fakeHome, boot } = require('./home-data-fixture.cjs');

function projectFolders(h) {
  return fs.readdirSync(path.join(h.directory, 'projects')).sort();
}

function registryRows(h) {
  return h.ctx.store.db.prepare('SELECT id, name, folder FROM projects ORDER BY id').all();
}

test('home data: GET /api/projects forwards to home and returns the local shape; without home it falls back to local', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const forwarded = await h.call('GET', '/api/projects');
  assert.equal(forwarded.status, 200);
  assert.deepEqual(forwarded.body, [
    { id: 'server-app', name: 'ServerApp', prefix: 'SRV', archived: false },
    { id: '77cf0ca6', name: '壳子', prefix: 'PJ', archived: false },
  ]);
  const seen = home.requests.find(request => request.path === '/api/projects');
  assert.ok(seen, 'home must receive /api/projects');
  assert.equal(seen.method, 'GET');
  assert.equal(seen.authorized, true);

  // 她那版「能不能建项目」的口子：?archived=all 回 200，服务器没有归档所以每项 archived 恒 false。
  const all = await h.call('GET', '/api/projects?archived=all');
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.map(project => project.archived), [false, false]);
  assert.equal(home.requests.at(-1).path, '/api/projects');

  const local = await boot(t);
  const fallback = await local.call('GET', '/api/projects');
  assert.equal(fallback.status, 200);
  assert.deepEqual(fallback.body, [{
    id: 'app', name: 'Application', prefix: 'APP', folder: 'Application',
    description: '', archived: false, repos: [],
  }]);
});

test('self-use project create: home builds it, the folder lands locally, the local registry stays put', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const rowsBefore = registryRows(h);
  const foldersBefore = projectFolders(h);
  const created = await h.call('POST', '/api/projects', { name: '新项目', prefix: 'NEW' });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body, {
    id: 'new-server-project', name: '新项目', prefix: 'NEW', archived: false, folder: '新项目',
  });
  assert.deepEqual(home.requests.at(-1), {
    method: 'POST', path: '/api/projects', body: { name: '新项目', prefix: 'NEW' }, authorized: true,
  });
  assert.deepEqual(projectFolders(h), [...foldersBefore, '新项目'].sort());
  assert.deepEqual(registryRows(h), rowsBefore, '她那版的项目名册只有服务器那一份');
});

test('self-use project create: the file panel entry builds the same thing', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const rowsBefore = registryRows(h);
  const created = await h.call('POST', '/api/project-tree/projects', { name: '面板建' });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.project, {
    id: 'new-server-project', name: '面板建', prefix: 'AUTO', archived: false, folder: '面板建',
  });
  assert.deepEqual(home.requests.at(-1).body, { name: '面板建' });
  assert.ok(projectFolders(h).includes('面板建'));
  assert.deepEqual(registryRows(h), rowsBefore);
  assert.ok((await h.call('GET', '/api/project-tree/projects')).body.projects
    .some(project => project.name === '面板建'), '文件面板按文件夹列项目，新文件夹要在里面');
});

test('self-use project create: prefixes are suggested by home, a taken one keeps its suggestion', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const rowsBefore = registryRows(h);
  const suggestion = await h.call('GET', '/api/projects/prefix-suggestion?name=%E6%96%B0');
  assert.equal(suggestion.status, 200);
  assert.deepEqual(suggestion.body, { prefix: 'SUG' });
  assert.equal(home.requests.at(-1).path, '/api/projects/prefix-suggestion?name=%E6%96%B0');

  home.status.set('POST /api/projects', {
    status: 409, body: { error: 'prefix_taken', detail: '前缀被占了', suggestion: 'ABC' },
  });
  const refused = await h.call('POST', '/api/projects', { name: '撞前缀', prefix: 'NEW' });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: 'prefix_taken', detail: '前缀被占了', suggestion: 'ABC' });
  assert.equal(projectFolders(h).includes('撞前缀'), false, '服务器拒了，这次建的空文件夹要收掉');
  assert.deepEqual(registryRows(h), rowsBefore);
});

test('self-use project create: home unreachable leaves nothing behind', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const foldersBefore = projectFolders(h);
  await home.stop();
  const failed = await h.call('POST', '/api/projects', { name: '连不上' });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /家里连不上/);
  assert.deepEqual(projectFolders(h), foldersBefore);
  assert.doesNotMatch(JSON.stringify(registryRows(h)), /连不上/);
});

test('self-use project create: a home that never answers keeps the folder and says it could not tell', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  home.hang = '/api/projects';
  const unclear = await h.call('POST', '/api/projects', { name: '没回明白' });
  assert.equal(unclear.status, 502);
  assert.match(unclear.body.error, /没回明白/);
  assert.ok(projectFolders(h).includes('没回明白'), '说不清的时候文件夹不收，家里可能已经建成了');
  assert.doesNotMatch(JSON.stringify(unclear.body), /建失败/);

  home.hang = null;
  home.status.set('POST /api/projects', { status: 200, body: { unexpected: true } });
  const unreadable = await h.call('POST', '/api/project-tree/projects', { name: '回话读不懂' });
  assert.equal(unreadable.status, 502);
  assert.match(unreadable.body.error, /没回明白/);
  assert.ok(projectFolders(h).includes('回话读不懂'));
});

test('self-use project create: a home that takes the request then loses the connection keeps the folder and says it could not tell', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  home.drop = '/api/projects';
  const unsure = await h.call('POST', '/api/projects', { name: '半路断了' });
  assert.equal(home.requests.at(-1).path, '/api/projects', '请求确实到了家，不是没发出去');
  assert.equal(unsure.status, 502);
  assert.match(unsure.body.error, /没回明白/);
  assert.ok(projectFolders(h).includes('半路断了'), '已经发出去的那一发可能在家里建成了，文件夹不收');
  assert.doesNotMatch(JSON.stringify(unsure.body), /建失败/);
});

test('self-use project create: a request on a pooled connection that is then lost is still could-not-tell', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  // 先读一次项目列表，把这个连接留在池子里；下面那一发 POST 就走同一条现成的连接，
  // 不会有 connect 事件，只有连接本来就开着这一条路能认出「发出去过」。
  assert.equal((await h.call('GET', '/api/projects')).status, 200);
  const lastIndex = path => home.requests.findLastIndex(request => request.method === 'POST' && request.path === path);
  const pooled = home.sockets[home.requests.findLastIndex(request => request.method === 'GET' && request.path === '/api/projects')];
  home.drop = '/api/projects';
  const unsure = await h.call('POST', '/api/projects', { name: '复用连接' });
  assert.equal(home.sockets[lastIndex('/api/projects')], pooled, '这一发确实走的是池子里那条连接');
  assert.equal(unsure.status, 502);
  assert.match(unsure.body.error, /没回明白/);
  assert.ok(projectFolders(h).includes('复用连接'), '家收下了，可能已经建成，文件夹不收');
});

test('self-use project create: a home that refuses with 5xx may have built it, so the folder stays', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  for (const status of [500, 504]) {
    home.status.set('POST /api/projects', { status, body: { error: 'upstream_broke' } });
    const sure = await h.call('POST', '/api/projects', { name: `服务器 ${status}` });
    assert.equal(sure.status, 502, `${status} 是说不清，不是「服务器拒了」`);
    assert.match(sure.body.error, /没回明白/);
    assert.ok(projectFolders(h).includes(`服务器 ${status}`), `${status} 可能是建好了才出的错，文件夹不收`);
  }
});

test('self-use project create: the file panel also calls a home 5xx could-not-tell, not the server word for it', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  home.status.set('POST /api/projects', { status: 500, body: { error: 'internal' } });
  const unsure = await h.call('POST', '/api/project-tree/projects', { name: '面板 500' });
  assert.equal(unsure.status, 502);
  assert.match(unsure.body.error, /没回明白/, '面板跟看板回同一句人话，不把服务器的 internal 透给她');
  assert.doesNotMatch(JSON.stringify(unsure.body), /internal/);
  assert.ok(projectFolders(h).includes('面板 500'), '5xx 可能建好了才出错，文件夹留着');
});

test('self-use project create: a home that no longer accepts this device key gets the same local answer on board and panel', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const rowsBefore = registryRows(h);
  home.status.set('POST /api/projects', { status: 401, body: { error: 'unauthorized' } });
  for (const [route, name] of [['/api/projects', '看板被拒'], ['/api/project-tree/projects', '面板被拒']]) {
    const refused = await h.call('POST', route, { name });
    assert.deepEqual(refused, {
      status: 403, body: { error: '家不再认这台设备的钥匙（可能已被收回），暂时读写不了家里的东西。', code: 'home_key_rejected' },
    }, route);
    assert.equal(projectFolders(h).includes(name), false, `${route}：家明确拒了，这次建的空文件夹收掉`);
  }
  assert.deepEqual(registryRows(h), rowsBefore);
});

test('self-use project create: a home that answers 200 but stops mid-body keeps the folder and says it could not tell', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  home.partial = '/api/projects';
  const unsure = await h.call('POST', '/api/projects', { name: '回了一半' });
  assert.equal(home.requests.at(-1).path, '/api/projects', '请求到了家，家也回了头');
  assert.equal(unsure.status, 502);
  assert.match(unsure.body.error, /没回明白/, 'body 只回了一截，算说不清');
  assert.ok(projectFolders(h).includes('回了一半'));
  assert.doesNotMatch(JSON.stringify(unsure.body), /建失败/);
});

// C-011 A：同名两发在途重叠时，被拒（或排队在后）的那发不许收掉另一发刚建成的文件夹。
// 家按到达顺序办、每发晚 30ms 回（像真网络），不靠家改顺序；两发真重叠。
test('self-use project create: same-name creates in flight queue up, so the 201 still has its folder', async t => {
  const scenario = async (first, second) => {
    const home = await fakeHome(t);
    const h = await boot(t, { home });
    home.onCreate = (body) => (body.prefix === 'BAD'
      ? { status: 409, body: { error: 'prefix_taken', detail: '前缀撞了', suggestion: 'XCZ' }, delayMs: 30 }
      : { status: 200, body: { id: `home-${body.name}`, name: body.name, prefix: body.prefix || 'AUTO' },
        delayMs: 30 });
    const one = h.call('POST', '/api/projects', first);
    await new Promise(resolve => setTimeout(resolve, 10));
    const two = h.call('POST', '/api/projects', second);
    return { h, home, results: await Promise.all([one, two]) };
  };
  // 先到的那发被家拒（撞前缀），后到的建成；再反过来各来一遍。
  for (const [label, first, second] of [
    ['被拒那发先到', { name: '并发丙', prefix: 'BAD' }, { name: '并发丙' }],
    ['建成那发先到', { name: '并发丙' }, { name: '并发丙', prefix: 'BAD' }],
  ]) {
    const { h, home, results } = await scenario(first, second);
    const built = results.find(result => result.status === 201);
    const refused = results.find(result => result.status !== 201);
    assert.ok(built, `${label}：有一发建成`);
    assert.equal(built.body.folder, '并发丙', `${label}：201 回话带着 folder`);
    assert.ok(projectFolders(h).includes('并发丙'), `${label}：201 时文件夹在`);
    assert.equal(refused.status, 409, `${label}：另一发回 409`);
    assert.equal(home.requests.filter(request => request.method === 'POST' && request.path === '/api/projects').length, 2,
      `${label}：家收到两发 POST；实际：${home.requests.map(request => `${request.method} ${request.path}`).join('、')}`);
  }
  // 两发一模一样：家按回话先后认名字，先到那发压 400ms。不排队时后到那发先拿 200，
  // 压住那发回来时名字已经有了 ⇒ 409，而它正是建文件夹的那发，一收就收掉 201 那份。
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const taken = new Set();
  let arrivals = 0;
  home.onCreate = (body) => ({
    delayMs: arrivals++ === 0 ? 400 : 0,
    decide: () => {
      if (taken.has(body.name)) return { status: 409, body: { error: 'name_taken', detail: '这个项目名已经有了' } };
      taken.add(body.name);
      return { status: 200, body: { id: `home-${body.name}`, name: body.name, prefix: 'AUTO' } };
    },
  });
  const one = h.call('POST', '/api/projects', { name: '并发丁' });
  await new Promise(resolve => setTimeout(resolve, 10));
  const two = h.call('POST', '/api/projects', { name: '并发丁' });
  const results = await Promise.all([one, two]);
  assert.equal(results.filter(result => result.status === 201).length, 1, '一发建成');
  assert.equal(results.filter(result => result.status === 409).length, 1, '另一发撞名');
  assert.ok(projectFolders(h).includes('并发丁'), '201 时文件夹在');
});

// C-011 C：收文件夹时自己抛错（里面已经被人写进东西）不许顶掉家的原话。
test('self-use project create: a home refusal keeps its own words when the new folder cannot be removed', async t => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-create-'));
  const documents = new ProjectDocuments({ projectsDir });
  t.after(() => {
    documents.detach();
    fs.rmSync(projectsDir, { recursive: true, force: true });
  });
  // 请求在途那一下有人往刚建的空文件夹里写了东西：收文件夹会抛 ENOTEMPTY。
  const ensure = documents.ensureProjectFolder.bind(documents);
  documents.ensureProjectFolder = (name) => {
    const folder = ensure(name);
    fs.writeFileSync(path.join(projectsDir, folder.name, 'note.md'), '在途时写进来的');
    return folder;
  };
  const cases = [
    { name: '同名拒', fields: { code: 'http_409', statusCode: 409, message: '这个项目名已经有了', upstreamBody: { error: 'name_taken', detail: '这个项目名已经有了' } }, status: 409, message: /这个项目名已经有了/ },
    { name: '没连上', fields: { code: 'network', connected: false, message: 'connect ECONNREFUSED' }, status: 502, message: /家里连不上，项目建不了/ },
  ];
  for (const item of cases) {
    const homeBridge = { requestData: () => Promise.reject(Object.assign(new Error(item.fields.message), item.fields)) };
    const error = await createHomeProject({ documents, homeBridge, name: item.name }).then(() => null, problem => problem);
    assert.ok(error, `${item.name}：应该抛`);
    assert.equal(error.statusCode, item.status, `${item.name}：原错的状态码`);
    assert.match(error.message, item.message, `${item.name}：回的是家的原话`);
    assert.equal(error.cleanupError?.code, 'ENOTEMPTY', `${item.name}：收不掉挂在 cleanupError 上`);
    assert.match(fs.readFileSync(path.join(projectsDir, item.name, 'note.md'), 'utf8'), /在途时写进来的/,
      `${item.name}：文件夹和里面的文件都留着`);
  }
});

test('self-use project create: the panel and the board keep the home words and no local path when cleanup fails', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const written = [];
  // 家收到请求、还没回的时候，往刚建好的那个文件夹里写一个文件。
  home.onCreate = (body) => {
    const folder = path.join(h.directory, 'projects', body.name);
    if (fs.existsSync(folder)) {
      fs.writeFileSync(path.join(folder, 'note.md'), '在途时写进来的');
      written.push(body.name);
    }
    return { status: 409, body: { error: 'name_taken', detail: '这个项目名已经有了' }, delayMs: 0 };
  };
  // 两处各用自己的名字：各自新建文件夹、各自走到收文件夹那一步。
  const board = await h.call('POST', '/api/projects', { name: '看板在途' });
  assert.equal(board.status, 409, '看板回拒的原话，不是 502');
  assert.equal(board.body.detail, '这个项目名已经有了');
  const panel = await h.call('POST', '/api/project-tree/projects', { name: '面板在途' });
  assert.equal(panel.status, 409, '面板回拒的原话');
  assert.match(JSON.stringify(panel.body), /这个项目名已经有了/);
  assert.doesNotMatch(JSON.stringify(panel.body), /ENOTEMPTY|\/projects/, '面板不透本机路径、不透收文件夹的错');
  assert.deepEqual(written, ['看板在途', '面板在途'], '两处都在家回话之前写进去了文件');
  for (const name of ['看板在途', '面板在途']) {
    assert.ok(projectFolders(h).includes(name), `${name}：文件夹留着`);
    assert.ok(fs.existsSync(path.join(h.directory, 'projects', name, 'note.md')), `${name}：里面那份文件也留着`);
  }
});

test('self-use project create: could-not-tell follows the code and the connected field, not the code alone', async t => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-create-'));
  const documents = new ProjectDocuments({ projectsDir });
  t.after(() => {
    documents.detach();
    fs.rmSync(projectsDir, { recursive: true, force: true });
  });
  const cases = [
    // 没连上就出了错：这一发根本没出去 ⇒ 新建的空文件夹收掉、回「家里连不上」（C-009）。
    { name: 'network 没连上', fields: { code: 'network', connected: false }, status: 502, message: /家里连不上/, folder: false },
    { name: 'timeout 没连上', fields: { code: 'timeout', connected: false }, status: 502, message: /家里连不上/, folder: false },
    // 连上过：家里可能已经收到并办了一半 ⇒ 文件夹留着、回「没回明白」（C-009）。
    { name: 'network 连上过', fields: { code: 'network', connected: true }, status: 502, message: /没回明白/, folder: true },
    { name: 'timeout 连上过', fields: { code: 'timeout', connected: true }, status: 502, message: /没回明白/, folder: true },
    // 连上以后那头关掉、5xx：照旧算说不清（C-006 / C-007 不变）。
    { name: 'disconnected', fields: { code: 'disconnected' }, status: 502, message: /没回明白/, folder: true },
    { name: '家回 500', fields: { code: 'http_500', connected: true, statusCode: 500 }, status: 502, message: /没回明白/, folder: true },
    // 家明确拒：原样往上给，新建的空文件夹收掉。
    { name: '家拒 409', fields: { code: 'http_409', statusCode: 409 }, status: 409, folder: false },
  ];
  for (const item of cases) {
    const homeBridge = { requestData: () => Promise.reject(Object.assign(new Error(item.fields.code), item.fields)) };
    const error = await createHomeProject({ documents, homeBridge, name: item.name }).then(() => null, problem => problem);
    assert.ok(error, `${item.name}：应该抛`);
    assert.equal(error.statusCode, item.status, `${item.name}：状态码`);
    if (item.message) assert.match(error.message, item.message, `${item.name}：人话`);
    assert.equal(fs.existsSync(path.join(documents.root, item.name)), item.folder, `${item.name}：文件夹留不留`);
  }
});

test('self-use project create: the file panel says home is down in words and leaves nothing behind', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const foldersBefore = projectFolders(h), rowsBefore = registryRows(h);
  await home.stop();
  const failed = await h.call('POST', '/api/project-tree/projects', { name: '面板连不上' });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /家里连不上/);
  assert.doesNotMatch(failed.body.error, /network/);
  assert.deepEqual(projectFolders(h), foldersBefore);
  assert.deepEqual(registryRows(h), rowsBefore);
});

test('self-use project create: a name that cleans to nothing never reaches home', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const foldersBefore = projectFolders(h);
  const empty = await h.call('POST', '/api/projects', { name: ' .. ' });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'invalid_project_document');
  const panel = await h.call('POST', '/api/project-tree/projects', { name: ' .. ' });
  assert.equal(panel.status, 400);
  assert.equal(panel.body.code, 'invalid_project_document');
  assert.equal(home.requests.some(request => request.method === 'POST'), false);
  assert.deepEqual(projectFolders(h), foldersBefore);
});

test('self-use project create: a name with a slash or dots cleans to one folder inside the root', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const escaped = await h.call('POST', '/api/projects', { name: '../x' });
  assert.equal(escaped.status, 201);
  assert.equal(escaped.body.folder, '-x');
  assert.deepEqual(home.requests.at(-1).body, { name: '-x' });
  assert.ok(projectFolders(h).includes('-x'));
  assert.equal(fs.existsSync(path.join(h.directory, 'x')), false, '项目根外面什么都不多');
  const slashed = await h.call('POST', '/api/projects', { name: 'a/b' });
  assert.equal(slashed.status, 201);
  assert.equal(slashed.body.folder, 'a-b');
  assert.equal(fs.existsSync(path.join(h.directory, 'a')), false);
});

test('self-use project create: an existing plain folder is reused untouched, even when home refuses', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const existing = path.join(h.directory, 'projects', '有东西');
  fs.mkdirSync(existing, { recursive: true });
  fs.writeFileSync(path.join(existing, 'keep.md'), '# keep');

  home.status.set('POST /api/projects', { status: 409, body: { error: 'name_taken', detail: '重名了' } });
  const refused = await h.call('POST', '/api/projects', { name: '有东西' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'name_taken');
  assert.equal(fs.readFileSync(path.join(existing, 'keep.md'), 'utf8'), '# keep', '服务器拒了也不许删原来就有的');

  home.status.delete('POST /api/projects');
  const reused = await h.call('POST', '/api/projects', { name: '有东西' });
  assert.equal(reused.status, 201);
  assert.equal(reused.body.folder, '有东西');
  assert.equal(fs.readFileSync(path.join(existing, 'keep.md'), 'utf8'), '# keep');
});

test('self-use project create: a symlink or a file in the way is refused before home hears about it', async t => {
  if (process.platform === 'win32') return t.skip('Windows 上建不了软链，这条照现有测试的跳法跳过');
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const outside = path.join(h.directory, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(h.directory, 'projects', '链接'));
  const linked = await h.call('POST', '/api/projects', { name: '链接' });
  assert.equal(linked.status, 400);
  assert.equal(linked.body.error, 'invalid_project_folder');

  fs.writeFileSync(path.join(h.directory, 'projects', '是文件'), 'x');
  const file = await h.call('POST', '/api/projects', { name: '是文件' });
  assert.equal(file.status, 400);
  assert.equal(file.body.error, 'invalid_project_folder');
  assert.equal(home.requests.some(request => request.method === 'POST'), false);
  assert.deepEqual(fs.readdirSync(outside), [], '根外面那个目录里什么都没多');
});

test('self-use project create: a repo is refused whole, and other project writes stay local-refused', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const foldersBefore = projectFolders(h);
  const withRepo = await h.call('POST', '/api/projects', { name: '带仓库', repo: '/tmp/repo' });
  assert.equal(withRepo.status, 409);
  assert.match(withRepo.body.detail, /去掉 repo 再建/);
  assert.equal(home.requests.some(request => request.method === 'POST'), false);
  assert.deepEqual(projectFolders(h), foldersBefore);

  for (const [method, route, body] of [
    ['GET', '/api/projects/candidates'],
    ['PUT', '/api/projects/discovery-consent', { allow: true }],
    ['GET', '/api/projects/folder-scan?root=/tmp'],
    ['PATCH', '/api/projects/app', { name: 'x' }],
    ['POST', '/api/projects/app/archive', { archived: true }],
    ['POST', '/api/projects/app/repos', { path: '/tmp/repo' }],
    ['DELETE', '/api/projects/app/repos', { path: '/tmp/repo' }],
  ]) {
    const refused = await h.call(method, route, body);
    assert.equal(refused.status, 409, route);
    assert.match(refused.body.error, /项目在服务器上/);
  }
  assert.ok(!home.requests.some(request => request.path.startsWith('/api/projects') && request.method !== 'GET'),
    '只有建项目那一下写请求去家里');
  assert.ok(!home.requests.some(request => request.path.startsWith('/api/projects?') || request.path.includes('folder-scan')
    || request.path.includes('candidates') || request.path.includes('discovery-consent')),
  '扫盘、候选、同意这些本机专属的口子一个都不许打到家里');
});