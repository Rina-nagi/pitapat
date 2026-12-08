const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'kit', 'tools', 'affected-tests.py');
// Which Python and which PATH:单在 test/system-python.js 一处判（Windows 上 PATH 上的 python + 宿主 PATH，POSIX 照旧）。
const { python: PYTHON, spawnPath: SPAWN_PATH, flags: PYTHON_FLAGS, skip: PYTHON_SKIP } = require('./system-python');
const GIT_ENV = {
  PATH: SPAWN_PATH, LANG: 'en_US.UTF-8',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
};

function regexEscape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The tool prints `cd <rel>` through Python's shlex.quote: a POSIX path stays bare, a
// Windows path (backslashes) comes back single-quoted. Assert what it should print on
// this host, not the other host's quoting.
function printedCd(rel) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(rel) ? rel : `'${rel}'`;
}

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(t, cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function tool(args) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, ...args], {
    encoding: 'utf8', env: { PATH: SPAWN_PATH, LANG: 'en_US.UTF-8' },
  });
}

function write(root, rel, text) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

function change(t, root, rel, text) {
  write(root, rel, text);
  git(t, root, 'add', '-A');
  git(t, root, 'commit', '-qm', 'change');
}

// 同一种 scripts 的仓只现建一份（git init / add / commit 各一次），之后每条复制一份到
// 自己的临时目录：工具看到的输入仓和现建的一样（提交时间也照抄）；模板留到这一份文件
// 跑完再删，复制出来的跟着各条的临时目录删。
const fixtureTemplates = new Map();
const templateDirs = [];
test.after(() => {
  for (const dir of templateDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// 一个小 JS 仓：lib/a.js → lib/b.js 引用链；test/ 下一份测试 + 一份帮手；
// helper.py 是测试脚本里写着的文件（改了 ⇒ 跑全量）；docs.md 谁都不读。
function buildFixture(t, scripts) {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'affected-template-')), 'repo');
  templateDirs.push(path.dirname(root));
  fs.mkdirSync(root, { recursive: true });
  write(root, 'package.json', JSON.stringify({
    name: 'fixture',
    scripts: scripts || { test: 'node --require=./test/env.js --test --test-timeout=20000 test/*.test.js' },
  }));
  write(root, 'lib/a.js', "const b = require('./b');\nmodule.exports = b;\n");
  write(root, 'lib/b.js', "module.exports = 1;\n");
  write(root, 'lib/reader.js', "const fs = require('fs');\nmodule.exports = fs.readFileSync('docs/note.md', 'utf8');\n");
  write(root, 'test/a.test.js', "const a = require('../lib/a');\nconst help = require('./helper-utils');\nhelp();\n");
  write(root, 'test/helper-utils.js', "module.exports = function help() {};\n");
  write(root, 'test/reader.test.js', "require('../lib/reader');\n");
  write(root, 'test/env.js', "// preloaded\n");
  write(root, 'docs/note.md', 'hi\n');
  git(t, root, 'init', '-q', '-b', 'main');
  git(t, root, 'add', '-A');
  git(t, root, 'commit', '-qm', 'init');
  return root;
}

function fixture(t, scripts) {
  const key = JSON.stringify(scripts || null);
  let template = fixtureTemplates.get(key);
  if (!template) {
    template = buildFixture(t, scripts);
    fixtureTemplates.set(key, template);
  }
  const root = path.join(tmpdir(t), 'repo');
  fs.cpSync(template, root, { recursive: true });
  return root;
}

module.exports = {
  ROOT, TOOL, PYTHON, SPAWN_PATH, PYTHON_FLAGS, PYTHON_SKIP, GIT_ENV,
  regexEscape, printedCd, tmpdir, git, tool, write, fixture, change,
};
