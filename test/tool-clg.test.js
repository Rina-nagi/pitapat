const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CLG = path.join(ROOT, 'kit', 'tools', 'clg.py');
const CLG_ADD = path.join(ROOT, 'kit', 'tools', 'clg-add.py');
const { python: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, skip: PYTHON_SKIP } = require('./system-python');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-clg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(tool, args, cwd) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', tool, ...args], {
    encoding: 'utf8',
    env: { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' },
    cwd,
  });
}

const CHANGELOG = [
  '━━ 2026-11-03（23:00 +08）· 新的一块',
  '新块正文，说工作台的事。',
  '',
  '━━ 2026-11-02（10:00 +08）· 中间',
  '中间正文，只有蘑菇。',
  '',
  '## 2026-11-01',
  '老块正文，工作台和蘑菇都有。',
  '',
].join('\n');

test('clg：多词是或、按块端出、最新在前、-n 限量、--all 全给、无日期标题整份算一块', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);
  const file = path.join(dir, 'changelog.md');
  fs.writeFileSync(file, CHANGELOG);

  const orResult = run(CLG, ['工作台', '不在的词', '--file', file], dir);
  assert.equal(orResult.status, 0, orResult.stderr);
  assert.match(orResult.stdout, /命中 2 个时间块/);
  assert.ok(orResult.stdout.indexOf('新的一块') < orResult.stdout.indexOf('━━ 2026-11-01'), '最新在前');
  assert.match(orResult.stdout, /› 新块正文/);
  assert.doesNotMatch(orResult.stdout, /中间正文，只有蘑菇。/);

  const limited = run(CLG, ['工作台', '--file', file, '-n', '1'], dir);
  assert.equal(limited.status, 0, limited.stderr);
  assert.match(limited.stdout, /命中 2 个时间块，下面是最近 1 个/);
  assert.match(limited.stdout, /还有 1 个更早的时间块，加 --all 看全部/);
  assert.doesNotMatch(limited.stdout, /老块正文/);

  const all = run(CLG, ['工作台', '--file', file, '--all'], dir);
  assert.match(all.stdout, /老块正文，工作台和蘑菇都有。/);
  assert.doesNotMatch(all.stdout, /加 --all 看全部/);

  const titleOnly = run(CLG, ['中间', '--file', file], dir);
  assert.equal(titleOnly.status, 0, titleOnly.stderr);
  assert.match(titleOnly.stdout, /命中 1 个时间块/);
  assert.match(titleOnly.stdout, /中间正文，只有蘑菇。/, '只写在标题里的词也搜得出整块');

  const plain = path.join(dir, 'plain.md');
  fs.writeFileSync(plain, '整份没有日期标题\n里面长着蘑菇\n');
  const noDate = run(CLG, ['蘑菇', '--file', plain], dir);
  assert.equal(noDate.status, 0, noDate.stderr);
  assert.match(noDate.stdout, /命中 1 个时间块/);
  assert.match(noDate.stdout, /整份没有日期标题/);

  const missing = run(CLG, ['词', '--file', path.join(dir, '没有.md')], dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /找不到 changelog/);

  const noHit = run(CLG, ['火星', '--file', file], dir);
  assert.equal(noHit.status, 0, noHit.stderr);
  assert.match(noHit.stdout, /没搜到/);
});

test('clg：不给 --file 认当前目录的 changelog.md；--help 可用', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, 'changelog.md'), CHANGELOG);
  const result = run(CLG, ['工作台'], dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /命中 2 个时间块/);

  const help = run(CLG, ['--help'], dir);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage: mousecrew-tool clg/);
});

function futureTitleLine() {
  const later = new Date(Date.now() + 3 * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  const day = `${later.getFullYear()}-${pad(later.getMonth() + 1)}-${pad(later.getDate())}`;
  const today = new Date();
  const todayDay = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  if (day !== todayDay) return null; // 午夜前三分钟，防跨天
  return `━━ ${day}（${pad(later.getHours())}:${pad(later.getMinutes())} +08）· 未来的条目`;
}

test('clg-add：@now 填当下、加在最上面、核行数、报道行数', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);
  const file = path.join(dir, 'changelog.md');
  fs.writeFileSync(file, CHANGELOG);
  const entry = path.join(dir, 'entry.md');
  fs.writeFileSync(entry, '━━ @now · 新条目\n新条目的正文。\n');

  const result = run(CLG_ADD, [entry, '--file', file], dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\+\d+ 行/);
  const written = fs.readFileSync(file, 'utf8');
  const firstLine = written.split('\n')[0];
  assert.match(firstLine, /^━━ \d{4}-\d{2}-\d{2}（\d{2}:\d{2} [^）]+）· 新条目$/);
  assert.equal(firstLine.includes('@now'), false);
  assert.equal(written.split('\n')[2], '', '条目和旧文之间空一行');
  assert.ok(written.endsWith(CHANGELOG), '旧内容原样跟在后面');
});

test('clg-add：空条目、第一行不对、钟点晚于现在、重复、条目文件没有，都拒、退 1、原文件字节不变', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);
  const file = path.join(dir, 'changelog.md');
  fs.writeFileSync(file, CHANGELOG);
  const before = () => fs.readFileSync(file, 'utf8');

  const empty = path.join(dir, 'empty.md');
  fs.writeFileSync(empty, '');
  const emptyResult = run(CLG_ADD, [empty, '--file', file], dir);
  assert.equal(emptyResult.status, 1);
  assert.match(emptyResult.stderr, /条目文件是空的/);
  assert.equal(before(), CHANGELOG);

  const malformed = path.join(dir, 'malformed.md');
  fs.writeFileSync(malformed, '没有前缀的第一行\n');
  const malformedResult = run(CLG_ADD, [malformed, '--file', file], dir);
  assert.equal(malformedResult.status, 1);
  assert.match(malformedResult.stderr, /第一行得以「━━ 」开头/);
  assert.equal(before(), CHANGELOG);

  const titleLine = futureTitleLine();
  if (titleLine === null) return t.skip('午夜前三分钟，跨天保护');
  const future = path.join(dir, 'future.md');
  fs.writeFileSync(future, `${titleLine}\n`);
  const futureResult = run(CLG_ADD, [future, '--file', file], dir);
  assert.equal(futureResult.status, 1);
  assert.match(futureResult.stderr, /比现在（\d{2}:\d{2}）还晚/);
  assert.equal(before(), CHANGELOG);

  const good = path.join(dir, 'good.md');
  fs.writeFileSync(good, '━━ 2026-01-02（15:04 +08）· 防重复的条目\n');
  assert.equal(run(CLG_ADD, [good, '--file', file], dir).status, 0);
  const afterFirst = before();
  const duplicate = run(CLG_ADD, [good, '--file', file], dir);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /已经在 changelog 里了/);
  assert.equal(before(), afterFirst);

  const missing = run(CLG_ADD, [path.join(dir, '没有这个条目.md'), '--file', file], dir);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /条目文件不存在/);
  assert.equal(before(), afterFirst);
});

test('clg-add：条目造成读回行数对不上 ⇒ 拒绝写入、原文件不变；changelog 还没有就建', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);
  const file = path.join(dir, 'changelog.md');
  fs.writeFileSync(file, CHANGELOG);

  const odd = path.join(dir, 'odd.md');
  fs.writeFileSync(odd, '━━ @now · 夹着孤回车的条目\n正文\r夹一行\n');
  const oddResult = run(CLG_ADD, [odd, '--file', file], dir);
  assert.equal(oddResult.status, 1);
  assert.match(oddResult.stderr, /行数不对/);
  assert.equal(fs.readFileSync(file, 'utf8'), CHANGELOG, '拒绝写入时原文件一个字不动');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.changelog-')), [], '不留临时文件');

  const freshDir = path.join(dir, 'fresh');
  fs.mkdirSync(freshDir);
  const created = run(CLG_ADD, [odd.replace('odd', 'never'), '--file', path.join(freshDir, 'changelog.md')], freshDir);
  assert.notEqual(created.status, 0, '条目文件不存在照样拒');

  const good = path.join(dir, 'good.md');
  fs.writeFileSync(good, '━━ @now · 头一条\n');
  const create = run(CLG_ADD, [good, '--file', path.join(freshDir, 'changelog.md')], freshDir);
  assert.equal(create.status, 0, create.stderr);
  assert.match(create.stdout, /新建/);
  assert.match(fs.readFileSync(path.join(freshDir, 'changelog.md'), 'utf8'), /^━━ \d{4}-\d{2}-\d{2}（\d{2}:\d{2} [^）]+）· 头一条\n+$/);

  const help = run(CLG_ADD, ['--help'], dir);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage: mousecrew-tool clg-add/);
});
