const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');


const ROOT = path.resolve(__dirname, '..');
const PUBLIC_REPOSITORY = 'Rina-nagi/pitapat';
const WINDOWS_SKIP = '发版只在 Apple Silicon Mac 上跑（desktop/scripts/package-mac.cjs 不是 darwin arm64 就拒），假 git / gh / npm 是 POSIX 可执行脚本，Windows 上起不了';
const test = process.platform === 'win32' ? name => nodeTest(name, { skip: WINDOWS_SKIP }) : nodeTest;
function harness(t, options = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
  const bin = path.join(base, 'bin'), directory = path.join(base, 'release'), calls = path.join(base, 'calls');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(calls);
  fs.mkdirSync(path.join(repo, 'desktop'), { recursive: true });
  fs.mkdirSync(directory, { recursive: true });
  const state = {
    head: 'a'.repeat(40), mainHead: 'a'.repeat(40), dirty: '', tags: [], releases: [], assets: null, runs: [],
    ...options,
  };
  const write = (name, source) => fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node\nconst fs = require('node:fs'), path = require('node:path');\nconst state = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(base, 'state.json'))}, 'utf8'));\nfs.appendFileSync(${JSON.stringify(path.join(calls, name + '.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');\nfs.appendFileSync(${JSON.stringify(path.join(base, 'timeline.log'))}, '${name} ' + Date.now() + ' ' + process.argv.slice(2).join(' ') + '\\n');\n${source}\n`, { mode: 0o755 });
  const save = () => fs.writeFileSync(path.join(base, 'state.json'), JSON.stringify(state, null, 2));
  save();
  write('git', [
    'const args = process.argv.slice(2);',
    "if (args[0] === 'status') { process.stdout.write(state.dirty); process.exit(0); }",
    "if (args[0] === 'rev-parse') { process.stdout.write(state.head + '\\n'); process.exit(0); }",
    "if (args[0] === 'ls-remote' && args.includes('--tags')) { if (state.tagsFail) process.exit(1); const tags = (state.tags || []).map(tag => 'x\\trefs/tags/' + tag); process.stdout.write(tags.join('\\n')); process.exit(0); }",
    "if (args[0] === 'ls-remote') { const match = state.branches?.[args[2]]; process.stdout.write(match ? match + '\\t' + args[2] + '\\n' : ''); if (args[2] === 'refs/heads/main') process.stdout.write(state.mainHead + '\\trefs/heads/main\\n'); process.exit(0); }",
    "if (args[0] === 'push') { process.exit(state.pushFails ? 1 : 0); }",
    'process.exit(0);',
  ].join('\n'));
  write('gh', [
    'const args = process.argv.slice(2);',
    'const emit = value => { process.stdout.write(JSON.stringify(value)); };',
    "if (args[0] === 'api') { if (state.tagApiFails) process.exit(1); emit((state.tags || []).map(tag => ({ ref: 'refs/tags/' + tag }))); process.exit(0); }",
    "if (args[0] === 'release' && args[1] === 'list') { emit(state.releases); process.exit(0); }",
    "if (args[0] === 'release' && args[1] === 'view') { if (!state.assets) process.exit(1); state.views = (state.views || 0) + 1; if (state.publishedAfterViews && state.views > state.publishedAfterViews) state.assets.isDraft = false; fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); const copy = JSON.parse(JSON.stringify(state.assets)); if (state.assetSizeDelta) copy.assets = copy.assets.map(asset => ({ ...asset, size: asset.size + state.assetSizeDelta })); emit(copy); process.exit(0); }",
    "if (args[0] === 'release' && args[1] === 'create') { const title = args[args.indexOf('--title') + 1]; state.assets = { name: title, url: 'https://example.test/draft', isDraft: true, assets: [] }; state.releases = [...(state.releases || []), { tagName: args[2], name: title, isDraft: true }]; fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); process.exit(0); }",
    "if (args[0] === 'release' && args[1] === 'upload') { const file = args[3]; const bytes = fs.readFileSync(file); state.assets.assets.push({ name: path.basename(file), size: bytes.length, digest: 'sha256:' + require('node:crypto').createHash('sha256').update(bytes).digest('hex') }); fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); process.exit(0); }",
    "if (args[0] === 'release' && args[1] === 'delete-asset') { state.assets.assets = state.assets.assets.filter(asset => asset.name !== args[3]); fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); process.exit(0); }",
    "if (args[0] === 'release' && args[1] === 'edit') { state.assets.name = args[args.indexOf('--title') + 1]; state.releases = (state.releases || []).map(release => release.tagName === args[2] ? { ...release, name: state.assets.name } : release); fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); process.exit(0); }",
    "if (args[0] === 'run' && args[1] === 'list') { state.runLists = (state.runLists || 0) + 1; fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); emit(state.runLists <= (state.runsHiddenForLists || 0) ? [] : state.runs); process.exit(0); }",
    "if (args[0] === 'run' && args[1] === 'download') { const target = args[args.indexOf('--dir') + 1]; for (const [name, body] of Object.entries(state.download || {})) { const file = path.join(target, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); } process.exit(0); }",
    "if (args[0] === 'release' && args[1] === 'download') { if (state.downloadFails) process.exit(1); process.exit(0); }",
    "if (args[0] === 'run' && (args[1] === 'watch' || args[1] === 'rerun')) {",
    "  if (args[1] === 'watch' && (state.watchMs || 0)) require('node:child_process').execFileSync('/bin/sleep', [String((state.watchMs || 0) / 1000)]);",
    "  if (args[1] === 'watch') { state.runs = (state.runs || []).map(run => ({ ...run, status: 'completed', conclusion: state.runOutcome === 'fail' ? 'failure' : 'success' })); fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); fs.appendFileSync(process.env.FAKE_TIMELINE, 'gh-end ' + Date.now() + '\\n'); }",
    "  process.exit(state.runOutcome === 'fail' ? 1 : 0);",
    '}',
    "if (args[0] === 'run' && args[1] === 'view') { emit({ status: 'completed', conclusion: state.runOutcome === 'fail' ? 'failure' : 'success' }); process.exit(0); }",
    'process.exit(0);',
  ].join('\n'));
  write('npm', [
    'const args = process.argv.slice(2);',
    "const output = args[args.indexOf('--') + 1];",
    "if (args.includes('package:server')) {",
    "  fs.mkdirSync(output, { recursive: true });",
    "  const stem = 'pitapat-server-1.0.0-linux-x64', bytes = Buffer.from('server-bytes');",
    "  fs.writeFileSync(path.join(output, stem + '.tar.xz'), bytes);",
    "  fs.writeFileSync(path.join(output, stem + '.json'), JSON.stringify({ name: 'pitapat-server', version: '1.0.0', platform: 'linux', arch: 'x64', node: '22.23.5', pi: '1.4.0', commit: state.head, sha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex'), size: bytes.length, unpackedSize: 16384 }));",
    "  if (state.serverFails) process.exit(1);",
    "  fs.writeSync(1, 'x'.repeat(200 * 1024));",
    "  fs.appendFileSync(process.env.FAKE_TIMELINE, 'npm-server-end ' + Date.now() + '\\n');",
    '  process.exit(0);',
    '}',
    "fs.mkdirSync(path.join(output, 'artifacts'), { recursive: true });",
    "const slow = state.packageDelayMs || 0;",
    "fs.writeFileSync(path.join(output, 'artifacts/.started'), String(Date.now()));",
    "for (const name of ['Pitapat-1.0.0-mac-arm64.dmg', 'Pitapat-1.0.0-mac-arm64.dmg.blockmap', 'Pitapat-1.0.0-mac-arm64.zip', 'latest-mac.yml']) fs.writeFileSync(path.join(output, 'artifacts', name), Math.random().toString(36));",
    "if (slow) require('node:child_process').execFileSync('/bin/sleep', [String(slow / 1000)]);",
    "fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ candidate: state.head, version: '1.0.0', artifacts: path.join(output, 'artifacts') }));",
    "fs.writeSync(1, 'x'.repeat(200 * 1024));",
    "fs.appendFileSync(process.env.FAKE_TIMELINE, 'npm-end ' + Date.now() + '\\n');",
    "if (state.packageFails) process.exit(1);",
    'process.exit(0);',
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: state.version || '1.0.0' }));
  fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), state.changelog || '# 记录\n\n## 1.0.0\n\n- 第一版\n\n## 0.9.0\n\n- 旧版\n');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_STATE: path.join(base, 'state.json'), FAKE_TIMELINE: path.join(base, 'timeline.log') };
  return {
    base, bin, directory, repo, state, env,
    sync: () => fs.writeFileSync(path.join(base, 'state.json'), JSON.stringify(state, null, 2)),
    timeline: () => (fs.existsSync(path.join(base, 'timeline.log')) ? fs.readFileSync(path.join(base, 'timeline.log'), 'utf8').trim().split('\n').map(line => line.split(' ')) : []),
    read: name => (fs.existsSync(path.join(calls, `${name}.log`)) ? fs.readFileSync(path.join(calls, `${name}.log`), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []),
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

function runRelease(fixture, version = '1.0.0', directory = fixture.directory) {
  const release = require(path.join(__dirname, '../desktop/scripts/release.cjs'));
  const previous = process.cwd(), previousPath = process.env.PATH, previousState = process.env.FAKE_STATE;
  process.chdir(fixture.repo);
  process.env.PATH = fixture.env.PATH;
  process.env.FAKE_STATE = fixture.env.FAKE_STATE;
  process.env.FAKE_TIMELINE = fixture.env.FAKE_TIMELINE;
  return release(version, directory, { root: fixture.repo })
    .then(value => ({ ok: true, value }), error => ({ ok: false, error }))
    .finally(() => {
      process.chdir(previous);
      process.env.PATH = previousPath;
      if (previousState === undefined) delete process.env.FAKE_STATE; else process.env.FAKE_STATE = previousState;
    });
}

function collectWindows(fixture) {
  const { collectWindowsPackage } = require('../desktop/scripts/release-windows.cjs');
  const { command, commandAsync } = require('../desktop/scripts/release-checks.cjs');
  const keys = ['PATH', 'FAKE_STATE', 'FAKE_TIMELINE'], previous = keys.map(key => process.env[key]);
  for (const key of keys) process.env[key] = fixture.env[key];
  return collectWindowsPackage({ root: fixture.repo, version: '1.0.0', directory: fixture.directory, head: 'a'.repeat(40), command, commandAsync })
    .then(value => ({ ok: true, value }), error => ({ ok: false, error }))
    .finally(() => keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; }));
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const runLists = fixture => fixture.read('gh').filter(args => args[0] === 'run' && args[1] === 'list').length;
const WINDOWS_DONE = {
  runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
  download: {
    'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
    'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
    'latest.yml': 'version: 1.0.0\n',
    'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
  },
};

const writeCommands = name => ({
  git: ['push'],
  gh: ['release create', 'release upload', 'release delete-asset', 'release edit', 'run rerun'],
  npm: [],
}[name] || []);
const writes = fixture => ['git', 'gh', 'npm'].flatMap(name => fixture.read(name)
  .filter(args => writeCommands(name).some(prefix => args.slice(0, prefix.split(' ').length).join(' ') === prefix))
  .map(args => `${name} ${args.join(' ')}`));

const STOPS = [
  ['工作区不干净', { dirty: ' M desktop/main/index.js\n' }, /工作区不干净/],
  ['HEAD 不等于 origin/main', { mainHead: 'b'.repeat(40) }, /不等于私有仓 origin\/main/],
  ['版本对不上', { version: '0.9.0', head: 'a'.repeat(40) }, /版本对不上/],
  ['CHANGELOG 没有那一节', { changelog: '# 记录\n\n## 0.9.0\n\n- 旧版\n' }, /没有以「## 1\.0\.0」开头的一节/],
  ['公开仓已有这个 tag', { tags: ['v1.0.0'] }, /公开仓已经有 tag v1\.0\.0/],
  ['公开仓已有正式 Release', { releases: [{ tagName: 'v1.0.0', name: 'Pitapat 1.0.0', isDraft: false }] }, /已经发布过/],
  ['不高于最新已发布', { releases: [{ tagName: 'v1.2.0', name: 'Pitapat 1.2.0', isDraft: false }] }, /不高于公开仓最新的已发布版本 v1\.2\.0/],
  ['同版本的别人草稿', { releases: [{ tagName: 'v1.0.0', name: '别人的草稿', isDraft: true }] }, /不是本命令写的那两种/],
];

for (const [name, options, message] of STOPS) {
  test(`核对不过就停下说人话、什么都不动：${name}`, async t => {
    const fixture = harness(t, options);
    t.after(fixture.cleanup);
    const result = await runRelease(fixture);
    assert.equal(result.ok, false, name);
    assert.match(result.error.message, message);
    assert.deepEqual(writes(fixture), [], `${name}：停下时不该有任何写的命令`);
  });
}

test('发版目录不是绝对路径、或者建不了，都停下', async t => {
  const fixture = harness(t);
  t.after(fixture.cleanup);
  const relative = await runRelease(fixture, '1.0.0', 'release');
  assert.match(relative.error.message, /绝对路径/);
  const blocked = path.join(fixture.base, 'blocked');
  fs.writeFileSync(blocked, 'not a directory');
  const result = await runRelease(fixture, '1.0.0', path.join(blocked, 'inner'));
  assert.equal(result.ok, false);
});

test('两边都到齐才建草稿：标题先带「没传完」，读回全对才改名，最后打网址', async t => {
  const fixture = harness(t, {
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, true, result.error && result.error.message);
  const gh = fixture.read('gh').map(args => args.join(' '));
  const create = gh.findIndex(line => line.startsWith('release create v1.0.0'));
  assert.ok(create >= 0);
  assert.match(gh[create], /--draft/);
  assert.match(gh[create], new RegExp(`--title Pitapat 1\\.0\\.0（没传完，别点发布）`));
  const rename = gh.findIndex(line => line.startsWith('release edit v1.0.0'));
  assert.ok(rename > create, '改名要在读回全对之后');
  assert.match(gh[rename], /--title Pitapat 1\.0\.0$/);
  const uploads = gh.filter(line => line.startsWith('release upload')).map(line => path.basename(line.split(' ')[3]));
  assert.deepEqual(uploads.sort(), ['Pitapat-1.0.0-mac-arm64.dmg', 'Pitapat-1.0.0-mac-arm64.dmg.blockmap',
    'Pitapat-1.0.0-mac-arm64.zip', 'Pitapat-1.0.0-win-x64.exe', 'Pitapat-1.0.0-win-x64.exe.blockmap', 'latest-mac.yml', 'latest.yml',
    'pitapat-server-1.0.0-linux-x64.json', 'pitapat-server-1.0.0-linux-x64.tar.xz'].sort());
  assert.match(result.value.url, /https:\/\/example\.test\/draft/);
  assert.deepEqual(gh.filter(line => /draft=false|--draft=false/.test(line)), [], '⛔ 任何把草稿变成正式的动作都不许有');
});

test('重跑：Mac 已出好不再出包、Windows 已下到不再下、草稿里已传对的不重传', async t => {
  const fixture = harness(t, {
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const first = await runRelease(fixture);
  assert.equal(first.ok, true, first.error && first.error.message);
  const after = name => fixture.read(name).length;
  const counts = { npm: after('npm'), ghDownload: fixture.read('gh').filter(args => args[0] === 'run' && args[1] === 'download').length };
  const second = await runRelease(fixture);
  assert.equal(second.ok, true, second.error && second.error.message);
  assert.equal(fixture.read('npm').length, counts.npm, 'Mac 不该重出');
  assert.equal(fixture.read('gh').filter(args => args[0] === 'run' && args[1] === 'download').length, counts.ghDownload, 'Windows 不该重下');
  assert.deepEqual(fixture.read('gh').filter(args => args[0] === 'release' && args[1] === 'upload').length, 9, '已传对的都不重传');
  assert.equal(second.value.renamed, false);
});

test('推过的分支远端不是这次的 HEAD：停下说清、⛔ 不强推', async t => {
  const fixture = harness(t, { branches: { 'refs/heads/windows-package/v1.0.0': 'b'.repeat(40) } });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /不强推/);
  assert.deepEqual(fixture.read('git').filter(args => args[0] === 'push'), []);
  assert.deepEqual(fixture.read('gh').filter(args => args[0] === 'release' && args[1] === 'create'), [], 'Windows 那支停了就不建草稿');
});

test('Mac 出包红了：停下贴最后几行、不建草稿', async t => {
  const fixture = harness(t, {
    packageFails: true,
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /Mac 出包红了/);
  assert.deepEqual(fixture.read('gh').filter(args => args[0] === 'release' && args[1] === 'create'), []);
});

test('Linux 后台包红了：停下贴最后几行、不建草稿', async t => {
  const fixture = harness(t, {
    serverFails: true,
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /Linux 后台包出包红了/);
  assert.deepEqual(fixture.read('gh').filter(args => args[0] === 'release' && args[1] === 'create'), []);
});

test('重跑：Linux 后台包已出好不再出', async t => {
  const fixture = harness(t, {
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  assert.equal((await runRelease(fixture)).ok, true);
  const serverCalls = () => fixture.read('npm').filter(args => args.join(' ').includes('package:server')).length;
  const before = serverCalls();
  assert.equal(before, 1);
  assert.equal((await runRelease(fixture)).ok, true);
  assert.equal(serverCalls(), before, 'Linux 后台包不该重出');
});

test('工作流没起来（额度）：每 10 秒列一次、等满 5 分钟还列不到才停下说清、报完不再列', async t => {
  const fixture = harness(t, { runs: [] });
  t.after(fixture.cleanup);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let settled = false;
  const pending = collectWindows(fixture).finally(() => { settled = true; });
  for (let waited = 10 * 1000; waited < 5 * 60 * 1000; waited += 10 * 1000) {
    t.mock.timers.tick(10 * 1000);
    await settle();
  }
  assert.equal(settled, false, '不到 5 分钟不该停');
  assert.equal(runLists(fixture), 30, '推完列一次，之后每 10 秒再列一次');
  t.mock.timers.tick(10 * 1000);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error.message, /推上去 5 分钟了还没有.*工作流可能没起来/);
  assert.equal(runLists(fixture), 31, '满 5 分钟那次还列不到才停，报错以后不再列');
});

test('推完分支头一次列不到运行（GitHub 还没建出来）：隔 10 秒再列，列到了照常取回 Windows 包', async t => {
  const fixture = harness(t, { ...WINDOWS_DONE, runsHiddenForLists: 1 });
  t.after(fixture.cleanup);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = collectWindows(fixture);
  assert.equal(runLists(fixture), 1, '推完先列一次');
  t.mock.timers.tick(10 * 1000 - 1);
  await settle();
  assert.equal(runLists(fixture), 1, '不到 10 秒不再列');
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.ok, true, result.error && result.error.message);
  assert.deepEqual(result.value.files.map(file => path.basename(file)), ['Pitapat-1.0.0-win-x64.exe', 'Pitapat-1.0.0-win-x64.exe.blockmap', 'latest.yml']);
  assert.equal(runLists(fixture), 2);
  const push = fixture.timeline().findIndex(([name, , ...args]) => name === 'git' && args[0] === 'push');
  const firstList = fixture.timeline().findIndex(([name, , ...args]) => name === 'gh' && args[0] === 'run' && args[1] === 'list');
  assert.ok(push >= 0 && firstList > push, '先推分支再列运行');
});

test('运行在期限前就建出来了、醒来时已过期限：照样认，不报没起来', async t => {
  const fixture = harness(t, { ...WINDOWS_DONE, runsHiddenForLists: 1 });
  t.after(fixture.cleanup);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = collectWindows(fixture);
  t.mock.timers.tick(10 * 60 * 1000);
  const result = await pending;
  assert.equal(result.ok, true, result.error && result.error.message);
  assert.equal(runLists(fixture), 2);
});

test('命令被时限掐掉：报「超过 N 秒没跑完」，不报空', async () => {
  const { command, commandAsync } = require('../desktop/scripts/release-checks.cjs');
  const sync = command('/bin/sleep', ['5'], { timeout: 200 });
  assert.equal(sync.ok, false);
  assert.match(sync.stderr, /超过 0\.2 秒没跑完，被掐掉了/);
  const later = await commandAsync('/bin/sleep', ['5'], { timeout: 200 });
  assert.equal(later.ok, false);
  assert.match(later.stderr, /超过 0\.2 秒没跑完，被掐掉了/);
  const plain = command('/bin/sh', ['-c', 'echo 坏了 >&2; exit 3']);
  assert.equal(plain.stderr, '坏了', '自己退出的照旧只报它自己说的');
});

function draftFixture(t, { assets = [], download } = {}) {
  const { publishDraft } = require('../desktop/scripts/release-draft.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-draft-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'Pitapat-1.0.0-mac-arm64.dmg');
  fs.writeFileSync(file, 'dmg-bytes');
  const titles = ['Pitapat 1.0.0（没传完，别点发布）', 'Pitapat 1.0.0'];
  const draft = { name: titles[0], url: 'https://example.test/draft', isDraft: true, assets: assets.map(name => ({ name, size: fs.statSync(file).size })) };
  const calls = [];
  const command = (name, args, options = {}) => {
    calls.push({ verb: args[1], timeout: options.timeout });
    if (args[1] === 'view') return { ok: true, stdout: JSON.stringify(draft) };
    if (args[1] === 'upload') draft.assets.push({ name: path.basename(args[3]), size: fs.statSync(args[3]).size });
    if (args[1] === 'download') {
      if (download) return download;
      fs.copyFileSync(file, path.join(args[args.indexOf('--dir') + 1], path.basename(file)));
    }
    if (args[1] === 'edit') draft.name = args[args.indexOf('--title') + 1];
    return { ok: true, stdout: '' };
  };
  const run = () => {
    try {
      return { ok: true, value: publishDraft({ root: directory, version: '1.0.0', directory, head: 'a'.repeat(40), changelog: '- 第一版', existing: draft,
        files: [file], command, publicRepository: PUBLIC_REPOSITORY, ourTitles: titles }) };
    } catch (error) {
      return { ok: false, error };
    }
  };
  return { calls, run, verbs: () => calls.map(call => call.verb) };
}
const timedOutDownload = () => require('../desktop/scripts/release-checks.cjs').command('/bin/sleep', ['5'], { timeout: 200 });

test('传大文件、读回下载不套默认两分钟时限', async t => {
  const draft = draftFixture(t);
  const result = draft.run();
  assert.equal(result.ok, true, result.error && result.error.message);
  const transfers = draft.calls.filter(call => call.verb === 'upload' || call.verb === 'download');
  assert.deepEqual(transfers.map(call => call.verb).sort(), ['download', 'upload'], '没摘要的那份要下回来核');
  for (const call of transfers) assert.ok(call.timeout >= 30 * 60 * 1000, `${call.verb} 只给了 ${call.timeout} 毫秒`);
});

test('续传前读回草稿里那份被时限掐掉：报读不到摘要和超时，停下不删不传', async t => {
  const draft = draftFixture(t, { assets: ['Pitapat-1.0.0-mac-arm64.dmg'], download: timedOutDownload() });
  const result = draft.run();
  assert.equal(result.ok, false);
  assert.match(result.error.message, /读不到 Pitapat-1\.0\.0-mac-arm64\.dmg 在草稿里的摘要（超过 0\.2 秒没跑完，被掐掉了），先停下/);
  assert.deepEqual(draft.verbs().filter(verb => ['delete-asset', 'upload', 'edit'].includes(verb)), []);
});

test('传完以后读回被时限掐掉：报读不回和超时，不报 sha256 对不上、不改名', async t => {
  const draft = draftFixture(t, { download: timedOutDownload() });
  const result = draft.run();
  assert.equal(result.ok, false);
  assert.match(result.error.message, /读不回 Pitapat-1\.0\.0-mac-arm64\.dmg 来核 sha256：超过 0\.2 秒没跑完，被掐掉了/);
  assert.doesNotMatch(result.error.message, /对不上/);
  assert.deepEqual(draft.verbs().filter(verb => verb === 'edit'), []);
});

test('读回的字节数对不上：不改名，停下', async t => {
  const fixture = harness(t, {
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  fixture.state.assetSizeDelta = 2;
  fixture.sync();
  const result = await runRelease(fixture);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /字节数对不上/);
  assert.deepEqual(fixture.read('gh').filter(args => args[0] === 'release' && args[1] === 'edit'), [], '对不上就不改名');
});

test('起出包子进程的环境里没有 GH_TOKEN / GITHUB_TOKEN', async t => {
  const fixture = harness(t, {
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  process.env.GH_TOKEN = 'secret-token';
  process.env.GITHUB_TOKEN = 'secret-token';
  t.after(() => { delete process.env.GH_TOKEN; delete process.env.GITHUB_TOKEN; });
  const envFile = path.join(fixture.base, 'child-env.json');
  const npmPath = path.join(fixture.bin, 'npm');
  const source = fs.readFileSync(npmPath, 'utf8').split('\n');
  source.splice(3, 0, `fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({ GH_TOKEN: process.env.GH_TOKEN ?? null, GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null }));`);
  fs.writeFileSync(npmPath, source.join('\n'), { mode: 0o755 });
  const result = await runRelease(fixture);
  assert.equal(result.ok, true, result.error && result.error.message);
  assert.deepEqual(JSON.parse(fs.readFileSync(envFile, 'utf8')), { GH_TOKEN: null, GITHUB_TOKEN: null });
});

test('工作流文件：push 触发、钉 sha、无 secrets、只读 contents、persist-credentials false', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/windows-package.yml'), 'utf8');
  assert.match(text, /on:\n  push:/);
  assert.doesNotMatch(text, /workflow_dispatch/);
  assert.doesNotMatch(text, /secrets\./);
  assert.match(text, /permissions:\n  contents: read/);
  assert.match(text, /persist-credentials: false/);
  assert.match(text, /node-version: '22\.19\.0'/);
  assert.match(text, /windows-2025/);
  const pins = [...text.matchAll(/uses: ([^#\n]+)#/g)].map(match => match[1].trim());
  assert.ok(pins.length >= 3);
  for (const pin of pins) assert.match(pin, /@[0-9a-f]{40}$/);
});
test('从真实 npm 入口跑：仓库根按脚本位置算，不会被 desktop/ 顶掉', async t => {
  const fixture = harness(t);
  t.after(fixture.cleanup);
  const release = require('../desktop/scripts/release.cjs');
  const result = await release('0.2.0', fixture.directory).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  assert.equal(result.ok, false, '真仓库 dirty / 版本 / tag 任何一条都该停下，但绝不能是「undefined」');
  assert.doesNotMatch(result.error.message, /undefined/, `根算错了才会拿 desktop/package.json 去读版本：${result.error.message}`);
});

test('读不到公开仓的 tag 就当失败，不当作没有', async t => {
  const fixture = harness(t, { tagApiFails: true });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /读不到公开仓的 tag/);
  assert.deepEqual(writes(fixture), []);
});

test('Mac 出包和 Windows 那半同时跑，不是串着等', async t => {
  const fixture = harness(t, {
    packageDelayMs: 3000,
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, true, result.error && result.error.message);
  const timeline = fixture.timeline();
  const npmStart = Number(timeline.find(([name, , ...rest]) => name === 'npm' && rest.join(' ').includes('package:mac'))[1]);
  const ghStart = Number(timeline.find(([name, , ...rest]) => name === 'gh' && rest.join(' ').includes('run list'))[1]);
  const npmEnd = Number(timeline.find(([name]) => name === 'npm-end')[1]);
  const serverStart = Number(timeline.find(([name, , ...rest]) => name === 'npm' && rest.join(' ').includes('package:server'))[1]);
  assert.ok(npmStart <= ghStart, `gh 要在 npm 还在跑的时候就开始：npm ${npmStart} / gh ${ghStart}`);
  assert.ok(ghStart <= npmEnd, `gh 那半要在 npm 结束之前起来：gh ${ghStart} / npm ${npmEnd}`);
  assert.ok(serverStart < npmEnd, `Linux 后台包要跟 Mac 那半同时出：server ${serverStart} / npm ${npmEnd}`);
});

test('Windows 工作流还在跑、出包输出又写满管道：Mac 和 Linux 都跑完，三样都成了才建草稿', async t => {
  const fixture = harness(t, {
    watchMs: 6000,
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'in_progress', conclusion: null, createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, true, result.error && result.error.message);
  const timeline = fixture.timeline();
  const at = match => Number(timeline.find(match)[1]);
  const macEnd = at(([name]) => name === 'npm-end');
  const linuxEnd = at(([name]) => name === 'npm-server-end');
  const windowsEnd = at(([name]) => name === 'gh-end');
  assert.ok(macEnd < windowsEnd, `Mac 要在 Windows 跑完前跑完（输出写满管道也不该被憋住）：mac ${macEnd} / gh-end ${windowsEnd}`);
  assert.ok(linuxEnd < windowsEnd, `Linux 要在 Windows 跑完前跑完：server ${linuxEnd} / gh-end ${windowsEnd}`);
});

test('同大小不同摘要的错包，重跑时删了重传', async t => {
  const fixture = harness(t, {
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const first = await runRelease(fixture);
  assert.equal(first.ok, true, first.error && first.error.message);
  const state = JSON.parse(fs.readFileSync(path.join(fixture.base, 'state.json'), 'utf8'));
  const target = state.assets.assets.find(asset => asset.name === 'Pitapat-1.0.0-mac-arm64.dmg');
  target.digest = 'sha256:' + 'b'.repeat(64);
  fs.writeFileSync(path.join(fixture.base, 'state.json'), JSON.stringify(state, null, 2));
  const uploadsBefore = fixture.read('gh').filter(args => args[0] === 'release' && args[1] === 'upload').length;
  const second = await runRelease(fixture);
  assert.equal(second.ok, true, second.error && second.error.message);
  const uploadsAfter = fixture.read('gh').filter(args => args[0] === 'release' && args[1] === 'upload').length;
  assert.equal(uploadsAfter, uploadsBefore + 1, '摘要对不上的那一份要删了重传');
  assert.ok(fixture.read('gh').some(args => args[0] === 'release' && args[1] === 'delete-asset' && args[3] === 'Pitapat-1.0.0-mac-arm64.dmg'));
});

test('写到一半发现草稿已经成了正式 Release：停下，不动它', async t => {
  const fixture = harness(t, {
    publishedAfterViews: 1,
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /已经是正式 Release 了|已经不是草稿了/);
  assert.deepEqual(fixture.read('gh').filter(args => args[0] === 'release' && ['upload', 'edit', 'delete-asset'].includes(args[1])), [],
    '成正式版以后一条写的命令都不该有');
});

test('CHANGELOG 里 1.2.30 那一节不算 1.2.3 的说明', async t => {
  const fixture = harness(t, { version: '1.2.3', changelog: '# 记录\n\n## 1.2.30\n\n- 不是这一版\n' });
  t.after(fixture.cleanup);
  const result = await runRelease(fixture, '1.2.3');
  assert.equal(result.ok, false);
  assert.match(result.error.message, /没有以「## 1\.2\.3」开头的一节/);
});

test('私仓读 tag 失败：停下，发版目录都不建', async t => {
  const fixture = harness(t, { tagsFail: true });
  t.after(fixture.cleanup);
  fs.rmSync(fixture.directory, { recursive: true, force: true });
  const result = await runRelease(fixture);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /读不到私有仓的 tag/);
  assert.equal(fs.existsSync(fixture.directory), false, '预检没过就不该落盘');
});

test('读不到草稿里那份的摘要：停下，不删也不传', async t => {
  const fixture = harness(t, {
    downloadFails: true,
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const first = await runRelease(fixture);
  assert.equal(first.ok, true, first.error && first.error.message);
  const state = JSON.parse(fs.readFileSync(path.join(fixture.base, 'state.json'), 'utf8'));
  for (const asset of state.assets.assets) delete asset.digest;
  fs.writeFileSync(path.join(fixture.base, 'state.json'), JSON.stringify(state, null, 2));
  const before = fixture.read('gh').filter(args => args[0] === 'release' && ['upload', 'delete-asset', 'edit'].includes(args[1])).length;
  const second = await runRelease(fixture);
  assert.equal(second.ok, false);
  assert.match(second.error.message, /读不到 .* 的摘要|读不到 .* 在草稿里的摘要/);
  assert.equal(fixture.read('gh').filter(args => args[0] === 'release' && ['upload', 'delete-asset', 'edit'].includes(args[1])).length, before,
    '摘要读不到就不该写');
});

test('草稿已经成了正式版：复核失败也不进修复路径', async t => {
  const fixture = harness(t, {
    runs: [{ databaseId: 7, headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', createdAt: '2026-11-23T10:00:00Z' }],
    download: {
      'Pitapat-1.0.0-win-x64.exe': 'exe-bytes',
      'Pitapat-1.0.0-win-x64.exe.blockmap': 'exe-map',
      'latest.yml': 'version: 1.0.0\n',
      'evidence/result.json': JSON.stringify({ candidate: 'a'.repeat(40), version: '1.0.0' }),
    },
  });
  t.after(fixture.cleanup);
  const first = await runRelease(fixture);
  assert.equal(first.ok, true, first.error && first.error.message);
  const state = JSON.parse(fs.readFileSync(path.join(fixture.base, 'state.json'), 'utf8'));
  state.assets.isDraft = false;
  fs.writeFileSync(path.join(fixture.base, 'state.json'), JSON.stringify(state, null, 2));
  const before = fixture.read('gh').filter(args => args[0] === 'release' && ['upload', 'delete-asset', 'edit'].includes(args[1])).length;
  const second = await runRelease(fixture);
  assert.equal(second.ok, false, '已经成了正式版就不再写它');
  assert.match(second.error.message, /已经是正式 Release 了|已经不是草稿了/);
  assert.equal(fixture.read('gh').filter(args => args[0] === 'release' && ['upload', 'delete-asset', 'edit'].includes(args[1])).length, before,
    '进这一步一条写的命令都不该有');
});
