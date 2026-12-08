const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'kit', 'tools', 'contract-check.py');
const { python: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, skip: PYTHON_SKIP } = require('./system-python');
const TOOLS_DIR = path.join(ROOT, 'kit', 'tools');
const TOOLS_BEFORE = fs.readdirSync(TOOLS_DIR);   // 套件级快照：跑完整个套件，工具目录不该多文件（记账、pycache）

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-check-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(t, cwd, ...args) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: {
      PATH: PYTHON_PATH, LANG: 'en_US.UTF-8',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

// 家里 selftest 的假模板：三条规矩凑齐〔见〕〔仓〕〔要有〕三种标记
const TPL = `# t
## 碰到这些要点名写

- **样张**：要写从空存储起、内容区。
  〔见：样张〕〔要有：存储＋内容区〕
- **每张 mousecrew**：要写 pgrep 那句。
  〔仓：mousecrew〕〔要有：pgrep〕
- **钥匙**：不进日志。
  〔见：钥匙〕

## 派出去以后
`;

function run(t, { template, contract_text, repo = '/x/sample-repo', name = 'mousecrew-t.md', args = ['--rules'], env = {} }) {
  const tmp = tmpdir(t);
  const contract = path.join(tmp, name);
  fs.writeFileSync(contract, contract_text);
  const env2 = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8', ...env };
  if (template !== undefined) {
    const p = path.join(tmp, 'tpl.md');
    fs.writeFileSync(p, template);
    env2.CONTRACT_TEMPLATE = p;
  }
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, contract, repo, ...args], { encoding: 'utf8', env: env2 });
  return { code: out.status, out: out.stdout + out.stderr };
}

test('contract-check --rules: 真模板读得通，报 6 条（有这 6 个标题就行，不写死总数）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, { contract_text: '【是什么】随便\n' });
  assert.ok(code === 0 || code === 1, `退 ${code}`);
  assert.match(out, /三、模板「碰到这些要点名写」：\d+ 条里命中/);
  for (const title of ['隐私 / 凭据', '在一条现成的路上加一个副作用', '两套真相', '有生有死', '冒充', '现场要用真的模型'])
    assert.ok(out.includes(title), `少了标题 ${title}`);
});

test('contract-check defaults to the shipped workflow template and reports a matched rule', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, { contract_text: '【是什么】截样张，从空存储起，尺寸指内容区\n' });
  assert.equal(code, 0, out);
  assert.match(out, /· 界面单要样张的（见：样张；模板第 \d+ 行）/);
});

test('contract-check --rules: 〔见〕命中缺〔要有〕⇒ ⛔ 退 1', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, { template: TPL, contract_text: '【是什么】截样张\n【共同验收】\n- ⛔ pgrep -fl\n【收口】\n' });
  assert.equal(code, 1);
  assert.match(out, /⛔ 样张/);
  assert.match(out, /存储、内容区/);
});

test('contract-check --rules: 〔要有〕写齐了 ⇒ 不 ⛔ 退 0', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, { template: TPL, contract_text: '【是什么】截样张，从空存储起，内容区 390×844\n【共同验收】\n- ⛔ pgrep -fl\n【收口】\n' });
  assert.equal(code, 0, out);
  assert.ok(!out.includes('⛔'), out);
});

test('contract-check --rules: 〔仓〕对的仓、合同没写要求的字 ⇒ ⛔', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, { template: TPL, contract_text: '【是什么】随便\n【收口】\n' });
  assert.equal(code, 1);
  assert.match(out, /⛔ 每张 mousecrew/);
});

test('contract-check --rules: 仓不对 ⇒〔仓〕那条不命中', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, { template: TPL, contract_text: '【是什么】随便\n【收口】\n', repo: '/x/other-repo', name: 'other-t.md' });
  assert.equal(code, 0);
  assert.match(out.split('没命中').pop(), /每张 mousecrew/);
});

test('contract-check --rules: 套话（共同验收）和【不做】里的字不点亮〔见〕', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const a = run(t, { template: TPL, contract_text: '【是什么】随便\n【共同验收】\n- 真钥匙别打印 pgrep\n【收口】\n' });
  assert.ok(!a.out.includes('· 钥匙'), a.out);
  const b = run(t, { template: TPL, contract_text: '【是什么】随便\n【不做】样张、钥匙\n【收口】\n' });
  assert.ok(!b.out.includes('· 钥匙') && !b.out.includes('样张（'), b.out);
});

test('contract-check --rules: 正文里提到【共同验收】【不做】不算节头，后面的字照样点亮〔见〕', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  for (const head of ['【共同验收】', '【不做】']) {
    const c = run(t, { template: TPL, contract_text: `【是什么】先照${head}跑一遍，再改钥匙那块\n【收口】\n` });
    assert.ok(c.out.includes('· 钥匙'), `${head}: ${c.out}`);
  }
});

test('contract-check --rules: 规矩写坏（没标记 / 半角冒号 / 空格 / 没标题）⇒ 退 2 报规矩读坏', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  for (const [tpl, want] of [
    [TPL.replace('  〔见：钥匙〕\n', ''), '规矩读坏'],
    [TPL.replace('〔见：钥匙〕', '〔见:钥匙〕'), '规矩读坏'],
    [TPL.replace('〔见：钥匙〕', '〔见：钥匙｜〕'), '空的一格'],
    [TPL.replace('## 碰到这些要点名写', '## 碰到这些'), '找不到'],
  ]) {
    const { code, out } = run(t, { template: tpl, contract_text: '【是什么】随便\n' });
    assert.equal(code, 2, out);
    assert.ok(out.includes(want), `${want}: ${out}`);
  }
});

test('contract-check --rules: 规矩读坏时，该 ⛔ 的合同报的是规矩读坏、不是 ⛔', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, {
    template: TPL.replace('  〔见：钥匙〕\n', ''),
    contract_text: '【是什么】截样张\n【收口】\n',   // 该 ⛔ 样张 的一张
  });
  assert.equal(code, 2, out);
  assert.match(out, /规矩读坏/);
});

test('contract-check --rules: 模板读不到 ⇒ 规矩读坏退 2（读不到不当没有）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { code, out } = run(t, { contract_text: '【是什么】截样张\n【收口】\n',
    env: { CONTRACT_TEMPLATE: path.join(os.tmpdir(), 'contract-check-no-such-template.md') } });
  assert.equal(code, 2, out);
  assert.match(out, /规矩读坏/);
});

// 四：【块】认读（整套跑，要一个真 git 仓）
const GOOD = `# t
> 档：中

【块】src
另动：\`docs/readme.md\`

【要交的】
1. 做 A

【验收】
- 单测：\`go()\` 回 1
`;

function makeRepo(t, name = 'mousecrew-r') {
  const tmp = tmpdir(t);
  const repo = path.join(tmp, name);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'function go() { return 1 }\n');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'readme.md'), '# r\n');
  git(t, tmp, 'init', '-q', 'mousecrew-r');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'x');
  return { tmp, repo };
}

function full(t, repo, tmp, text) {
  const contract = path.join(tmp, 'c.md');
  fs.writeFileSync(contract, text);
  const tpl = path.join(tmp, 'tpl.md');
  fs.writeFileSync(tpl, TPL.replace('〔仓：mousecrew〕〔要有：pgrep〕', '〔仓：nothing-matches〕'));
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, contract, repo, 'HEAD', '--brief'], {
    encoding: 'utf8',
    env: { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8', HOME: tmp, CONTRACT_TEMPLATE: tpl },
  });
  return { code: out.status, four: (out.stdout.split('四、')[1] || '').split('三、')[0], all: out.stdout + out.stderr };
}

// 没分块说明的仓：按目录前两层认块，来源写「按目录算」
test('contract-check 四：没分块说明 ⇒ 块按目录认、打出按目录算；另动打它在哪一块；没有【块】⇒ ⛔ 退 1', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, tmp } = makeRepo(t);
  const { code, four } = full(t, repo, tmp, GOOD);
  assert.equal(code, 0, four);
  assert.ok(!four.includes('⛔'), four);
  assert.match(four, /✓ 块：src（没有分块说明，按目录算）（1 份）/, four);
  assert.match(four, /✓ 另动：docs\/readme\.md（在 docs（没有分块说明，按目录算）/, four);
  const bad = full(t, repo, tmp, GOOD.replace('【块】src', '【准改的文件】\n1. `src/a.js`\n\n【块x】'));
  assert.equal(bad.code, 1, bad.four);
  assert.match(bad.four, /⛔ 没有【块】这一节/, bad.four);
});

test('contract-check 四：块名认不出 ⇒ ⛔ 退 1、列出这个仓的块（文件数从多到少）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, tmp } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'src', 'big'), { recursive: true });
  for (const f of ['x.js', 'y.js', 'z.js']) fs.writeFileSync(path.join(repo, 'src', 'big', f), 'module.exports = 1\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'big');
  const { code, four } = full(t, repo, tmp, GOOD.replace('【块】src\n', '【块】src/不存在的块\n'));
  assert.equal(code, 1, four);
  assert.match(four, /⛔ 【块】里的块名认不出/, four);
  assert.match(four, /src\/big（3 份）/, four);
});

// 归属表：「## 文件归属表」下「### 块名」再「- 路径」，路径相对说明所在目录
test('contract-check 四：归属表认块、来源打出哪份分块说明；小块各算一块、写大块 ⚠️ 分了小块', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, tmp } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'module.exports = 2\n');
  fs.writeFileSync(path.join(repo, 'src', 'ARCHITECTURE.md'), `# src

## 文件归属表

### 窗口
- a.js

#### 副窗
- b.js
`);
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'arch');
  const text = GOOD.replace('【块】src\n', '【块】src/窗口\n');
  const { code, four } = full(t, repo, tmp, text);
  assert.equal(code, 0, four);
  assert.match(four, /✓ 块：src\/窗口（src\/ARCHITECTURE\.md）（2 份）/, four);
  assert.match(four, /⚠️ src\/窗口 分了小块/, four);
  // 只点小块：认得到小块本身
  const sub = full(t, repo, tmp, GOOD.replace('【块】src\n', '【块】src/窗口/副窗\n'));
  assert.equal(sub.code, 0, sub.four);
  assert.match(sub.four, /✓ 块：src\/窗口\/副窗（src\/ARCHITECTURE\.md）（1 份）/, sub.four);
});

// Partitions 目录表：「## Partitions」每条开头的 `目录/`，文件归最长的那个目录；
// 开头是 `文件名` 的那条登记说明所在目录根上的文件
test('contract-check 四：Partitions 目录表认块；根上登记的文件归目录那块', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'kit', 'tools'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'kit', 'seat'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'kit', 'tools', 'a.py'), 'x = 1\n');
  fs.writeFileSync(path.join(repo, 'kit', 'seat', 'b.md'), 'x\n');
  fs.writeFileSync(path.join(repo, 'kit', 'bin.x'), 'x\n');
  fs.writeFileSync(path.join(repo, 'kit', 'ARCHITECTURE.md'), `# kit

## Partitions

- \`tools/\` 工具
- \`seat/\` 说明书
- \`bin.x\` 根上这份
`);
  git(t, tmp, 'init', '-q', 'repo');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'x');
  const contract = `# t

【块】kit/seat
另动：\`kit/bin.x\`

【要交的】
1. 做 A
`;
  const { code, four } = full(t, repo, tmp, contract);
  assert.equal(code, 0, four);
  assert.match(four, /✓ 块：kit\/seat（kit\/ARCHITECTURE\.md）（1 份）/, four);
  assert.match(four, /✓ 另动：kit\/bin\.x（在 kit（kit\/ARCHITECTURE\.md）/, four);
});

// 测试和分块说明不归块：改它们是块里的联动
test('contract-check 四：测试和分块说明本身不归块；块外源文件在二里标 ⚠️ 块外', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, tmp } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'test', 'a.test.js'), 'const goHelper = 1\n');
  fs.writeFileSync(path.join(repo, 'docs', 'other.js'), 'const goHelper = 1\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'more');
  const text = GOOD.replace('1. 做 A', '1. 改 `goHelper()`');
  assert.ok(text.includes('`goHelper()`'), text);
  const { code, four, all } = full(t, repo, tmp, text);
  assert.equal(code, 0, four);
  const two = (all.split('二、')[1] || '').split('三、')[0];
  // docs/other.js 在块外（没进另动）⇒ ⚠️ 块外；test/a.test.js 是测试另算
  assert.match(two, /⚠️ `goHelper`：块外源文件 1 份：docs\/other\.js/, two);
  assert.match(two, /另有块外的测试 1 份/, two);
  assert.ok(!/✓ 块：.*test\/a\.test\.js/.test(four), four);
});

test('contract-check 四：另动写了、仓里没有的打出来（新建的就对）不算 ⛔；另动认到好几份 ⇒ ⛔ 写全路径', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, tmp } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lib', 'a.js'), 'module.exports = 2\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'lib');
  const text = GOOD.replace('另动：`docs/readme.md`', '另动：`src/new.js`（新建）');
  const { code, four } = full(t, repo, tmp, text);
  assert.equal(code, 0, four);
  assert.match(four, /另动里写了、仓里没有的/, four);
  assert.match(four, /src\/new\.js/, four);
  const dup = full(t, repo, tmp, GOOD.replace('另动：`docs/readme.md`', '另动：`a.js`'));
  assert.equal(dup.code, 1, dup.four);
  assert.match(dup.four, /⛔ 另动的 `a\.js` 认到仓里 2 份/, dup.four);
});

test('contract-check 二：正文里提到【共同验收】不算节头，后面括着的名字照样去搜', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, tmp } = makeRepo(t);
  const text = GOOD.replace('【块】src', '【是什么】先照【共同验收】跑一遍，再改 `doThing`\n\n【块】src');
  const { all } = full(t, repo, tmp, text);
  const two = (all.split('二、')[1] || '').split('三、')[0];
  assert.match(two, /doThing/, two);
});

test('contract-check 二：目录不叫 src 的仓照样搜；中文文件名第一样打得出', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lib', 'helper.go'), 'package lib\n\nfunc helper() int { return 1 }\n');
  fs.writeFileSync(path.join(repo, 'test', 'helper_test.go'), 'package test\n');
  fs.writeFileSync(path.join(repo, '规矩.md'), '第一条：helper() 在 lib/helper.go:4\n');
  git(t, tmp, 'init', '-q', 'repo');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'x');
  const contract = path.join(tmp, 'c.md');
  fs.writeFileSync(contract, `# t
> 档：中

【块】lib
另动：\`规矩.md\`

【要交的】
1. \`helper()\` 的返回值改 2（见 规矩.md:1）

【验收】
- 单测过
`);
  const tpl = path.join(tmp, 'tpl.md');
  fs.writeFileSync(tpl, TPL.replace('〔仓：mousecrew〕〔要有：pgrep〕', '〔仓：nothing〕'));
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, contract, repo, 'HEAD', '--brief'], {
    encoding: 'utf8',
    env: { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8', HOME: tmp, CONTRACT_TEMPLATE: tpl },
  });
  const all = out.stdout + out.stderr;
  // 第一样：中文文件名规矩.md:1 打得出原文
  assert.match(all, /规矩\.md:1/);
  assert.match(all, /第一条/);
  // 第二样：lib/ 目录里的 helper 搜得到（不限 src）；搜不到会打 ⚠️ 仓里一处都没有
  assert.match(all, /✓ `helper`：\d+ 份，源文件都在块里/);
  assert.ok(!/⚠️ `helper`：仓里一处都没有/.test(all), all);
});

test('contract-check：跑完不写任何文件（App 目录和仓都没有新文件）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'a.js'), 'module.exports = 1\n');
  git(t, tmp, 'init', '-q', 'repo');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'x');
  const contract = path.join(tmp, 'c.md');
  fs.writeFileSync(contract, '【是什么】随便\n【收口】\n');
  const before = new Set(fs.readdirSync(repo));
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, contract, repo, 'HEAD', '--rules'], {
    encoding: 'utf8', env: { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' },
  });
  assert.deepEqual([...fs.readdirSync(repo)].filter(f => !before.has(f)), []);
});

test('contract-check：--hits 不认，回用法', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const contract = path.join(tmp, 'c.md');
  fs.writeFileSync(contract, '【是什么】随便\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, contract, '/x/repo', '--hits'], { encoding: 'utf8', env: { PATH: PYTHON_PATH } });
  assert.notEqual(out.status, 0);
  assert.match(out.stdout + out.stderr, /用法|mousecrew-tool contract-check/);
});

test('contract-check：整个套件跑完，工具目录没有新文件', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  assert.deepEqual(fs.readdirSync(TOOLS_DIR).filter(f => !TOOLS_BEFORE.includes(f)), []);
});

// 块认法本身的单元测试（不用 git，直接喂文件清单和说明文本）
function blockmapProbe(t, body) {
  const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(TOOLS_DIR)})
from lib.blocklib import BlockMap
${body}
`;
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', script], {
    encoding: 'utf8', env: { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' },
  });
  assert.equal(out.stderr, '', out.stderr);
  assert.equal(out.status, 0, out.stdout);
  return JSON.parse(out.stdout);
}

const BLOCK_SRC = `
docs = {
  'src/ARCHITECTURE.md': '## 文件归属表\\n\\n### 窗口\\n- a.js\\n#### 副窗\\n- b.js\\n',
  'kit/ARCHITECTURE.md': '## Partitions\\n\\n- \`tools/\` t\\n- \`seat/\` s\\n- \`bin.x\` root\\n',
}
files = ['src/a.js', 'src/b.js', 'src/c.js', 'kit/tools/x.py', 'kit/seat/y.md', 'kit/bin.x',
         'kit/other/z.py', 'top.js', 'deep/inside/file.js', 'test/x.test.js', 'src/ARCHITECTURE.md', 'kit/ARCHITECTURE.md']
bm = BlockMap(files, lambda p: docs.get(p, ''))
`;

test('blocklib：归属表认到块和小块；Partitions 目录表认到目录块和根上文件', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const got = blockmapProbe(t, BLOCK_SRC + `
print(json.dumps({
  'a': bm.of('src/a.js'), 'b': bm.of('src/b.js'), 'c': bm.of('src/c.js'),
  'tools': bm.of('kit/tools/x.py'), 'seat': bm.of('kit/seat/y.md'), 'binx': bm.of('kit/bin.x'),
  'other': bm.of('kit/other/z.py'),
}, ensure_ascii=False))
`);
  assert.equal(got.a, 'src/窗口');
  assert.equal(got.b, 'src/窗口/副窗');
  assert.equal(got.c, 'src');          // 归属表没管到的按目录前两层
  assert.equal(got.tools, 'kit/tools');
  assert.equal(got.seat, 'kit/seat');
  assert.equal(got.binx, 'kit');       // 根上登记的文件归目录那块
  assert.equal(got.other, 'kit/other');
});

test('blocklib：没说明按目录前两层、根上文件自己一块；测试和分块说明不归块', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const got = blockmapProbe(t, BLOCK_SRC + `
print(json.dumps({
  'top': bm.of('top.js'), 'deep': bm.of('deep/inside/file.js'),
  'test': bm.of('test/x.test.js'), 'doc': bm.of('src/ARCHITECTURE.md'),
  'why_test': bm.why_none('test/x.test.js'),
}, ensure_ascii=False))
`);
  assert.equal(got.top, 'top.js');             // 根上的文件各自一块
  assert.equal(got.deep, 'deep/inside');       // 按路径前两层
  assert.equal(got.test, null);
  assert.equal(got.doc, null);
  assert.match(got.why_test, /联动/);
});

test('blocklib：分块说明「## 联动文件」登了的表不归块；没登的同目录文件照旧按目录算', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const got = blockmapProbe(t, `
docs = {
  'src/ARCHITECTURE.md': '## 文件归属表\\n\\n### 窗口\\n- a.js\\n\\n## 联动文件\\n\\n说明\\n\\n- lib/one.tsv\\n- src/lib/two.tsv\\n- lib/gone.tsv\\n',
}
files = ['src/a.js', 'src/lib/one.tsv', 'src/lib/two.tsv', 'src/lib/other.tsv', 'src/ARCHITECTURE.md']
bm = BlockMap(files, lambda p: docs.get(p, ''))
print(json.dumps({
  'a': bm.of('src/a.js'), 'one': bm.of('src/lib/one.tsv'), 'two': bm.of('src/lib/two.tsv'),
  'other': bm.of('src/lib/other.tsv'), 'why': bm.why_none('src/lib/one.tsv'),
  'blocks': sorted(bm.blocks), 'declared': sorted(bm.declared),
}, ensure_ascii=False))
`);
  assert.equal(got.a, 'src/窗口');
  assert.equal(got.one, null);                  // 相对说明所在目录
  assert.equal(got.two, null);                  // 从仓根写起
  assert.equal(got.other, 'src/lib');           // 没登的照旧按目录前两层
  assert.match(got.why, /联动/);
  assert.deepEqual(got.blocks, ['src/lib', 'src/窗口']);
  assert.deepEqual(got.declared, ['src/lib/one.tsv', 'src/lib/two.tsv']);   // 仓里没有的不登
});

test('blocklib：named 一项一项认——顺带出现不算、括号说明不算、反引号整项算、顿号逗号隔开都认', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const got = blockmapProbe(t, BLOCK_SRC + `
named, unsure = bm.named('src/窗口\\n另动：\`kit/bin.x\`')
incidental, _u1 = bm.named('只改这个窗口的样子')
paren, _u2 = bm.named('src/窗口（就是 a.js 那块）')
ticked, _u3 = bm.named('\`src/窗口\`')
multi, _u4 = bm.named('src/窗口、kit/tools，kit/seat')
tail, _u5 = bm.named('窗口/副窗')
print(json.dumps({'named': named, 'incidental': incidental, 'paren': paren, 'ticked': ticked,
                  'multi': multi, 'tail': tail}, ensure_ascii=False))
`);
  assert.deepEqual(got.named, ['src/窗口']);
  assert.deepEqual(got.incidental, []);
  assert.deepEqual(got.paren, ['src/窗口']);
  assert.deepEqual(got.ticked, ['src/窗口']);
  assert.deepEqual(got.multi.sort(), ['kit/seat', 'kit/tools', 'src/窗口']);
  assert.deepEqual(got.tail, ['src/窗口/副窗']);
});

test('blocklib：短名全仓唯一才认、不唯一报认不准', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const got = blockmapProbe(t, `
docs = {
  'src/ARCHITECTURE.md': '## 文件归属表\\n\\n### 窗口\\n- a.js\\n',
  'desktop/ARCHITECTURE.md': '## 文件归属表\\n\\n### 窗口\\n- b.js\\n',
}
files = ['src/a.js', 'desktop/b.js', 'src/ARCHITECTURE.md', 'desktop/ARCHITECTURE.md']
bm = BlockMap(files, lambda p: docs.get(p, ''))
unique, unsure_u = bm.named('窗口')
both, unsure_b = bm.named('src/窗口')
print(json.dumps({'unique': unique, 'unsure_u': unsure_u, 'both': both}, ensure_ascii=False))
`);
  assert.deepEqual(got.unique, []);
  assert.deepEqual(Object.keys(got.unsure_u), ['窗口']);
  assert.deepEqual(got.unsure_u['窗口'].sort(), ['desktop/窗口', 'src/窗口']);
  assert.deepEqual(got.both, ['src/窗口']);
});


test('C-004：Partitions 只登记一份时，没登记的同层文件照目录也归同一块', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'kit'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'kit', 'listed.js'), 'x = 1\n');
  fs.writeFileSync(path.join(repo, 'kit', 'unlisted.js'), 'y = 2\n');
  fs.writeFileSync(path.join(repo, 'kit', 'ARCHITECTURE.md'), `# kit

## Partitions

- \`listed.js\` 登记的这一份
`);
  git(t, tmp, 'init', '-q', 'repo');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'x');
  const contract = `# t

【块】kit

【要交的】
1. 做 A
`;
  const { code, four } = full(t, repo, tmp, contract);
  assert.equal(code, 0, four);
  assert.match(four, /✓ 块：kit（没有分块说明，按目录算）（2 份）/, four);
});

test('C-005：grep 记录那行写的不进另动、块外提示照出；正文行写块名不算点块；【块】同一行的另动照认', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, tmp } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'guide.js'), 'const goHelper = 1\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'more');

  // 一：grep 记录里的 docs/guide.js 不算准改，第二样照报块外
  const grepContract = `# t

【块】src
我 grep 了什么：\`docs/guide.js\` 命中 \`goHelper\`，不用改

【要交的】
1. 改 \`goHelper()\`
`;
  const first = full(t, repo, tmp, grepContract);
  const two = (first.all.split('二、')[1] || '').split('三、')[0];
  assert.match(two, /⚠️ `goHelper`：块外源文件 1 份：docs\/guide\.js/, two);
  assert.ok(!first.four.includes('✓ 另动'), first.four);

  // 二：正文行里写块名不算点块，块名只认【块】那一行
  const bodyContract = `# t

【块】src
正文里写到 docs 不算

【要交的】
1. 做 A
`;
  const second = full(t, repo, tmp, bodyContract);
  assert.equal(second.code, 0, second.four);
  assert.match(second.four, /✓ 块：src（/, second.four);
  const namedBlocks = (second.four.match(/✓ 块：/g) || []).length;
  assert.equal(namedBlocks, 1, second.four);
  assert.equal(/✓ 块：docs（/.test(second.four), false, second.four);

  // 三：另动写在【块】同一行照认；写在单独一行也照认
  for (const layout of ['same', 'own']) {
    const extraContract = layout === 'same'
      ? '# t\n\n【块】src 另动：\`docs/guide.js\`\n\n【要交的】\n1. 做 A\n'
      : '# t\n\n【块】src\n另动：\`docs/guide.js\`\n\n【要交的】\n1. 做 A\n';
    const got = full(t, repo, tmp, extraContract);
    assert.equal(got.code, 0, `${layout}: ${got.four}`);
    assert.match(got.four, /✓ 另动：docs\/guide\.js/, `${layout}: ${got.four}`);
  }
});
