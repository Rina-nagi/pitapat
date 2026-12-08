'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const atomicFile = require('../src/lib/atomic-file');
const {
  MANIFEST, hasManifest, inheritOption, inheritClaudeSettings, rewriteJsonPaths, pathPrefix,
} = require('../src/lib/claude-account-inherit');

const SHIPPED = [
  'settings.json', 'CLAUDE.md', 'keybindings.json', 'plugins/known_marketplaces.json',
  'plugins/installed_plugins.json', 'agents/a.md', 'commands/c.md', 'output-styles/o.md',
  'rules/r.md', 'hooks/guard.sh', 'workflows/w.md', 'routines/ro.md', 'themes/t.json',
  'plugins/marketplaces/official/plugin.txt', 'plugins/cache/market/plugin/README.md',
  'skills/own/k.md', 'projects/p1/memory/m1.md', 'projects/p1/memory/nested/m2.md',
];
const MEMORY_SOURCE = '---\nname: m1\nmetadata:\n  originSessionId: 7f9c-legacy\n---\n正文里也有一句 originSessionId: 要留着\n';

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-inherit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, defaultHome: path.join(root, 'default'), account: path.join(root, 'accounts', 'account-a') };
}

function put(home, relative, content, mode = 0o644) {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
}

function fillDefault(home) {
  put(home, 'settings.json', '{"theme":"dark","model":"opus"}\n');
  put(home, 'CLAUDE.md', '# 这台的说明\n');
  put(home, 'keybindings.json', '{"bindings":[]}\n');
  put(home, 'plugins/known_marketplaces.json', `${JSON.stringify({
    official: { source: { source: 'github', repo: 'x/y' }, installLocation: path.join(home, 'plugins/marketplaces/official') },
    local: { source: { source: 'directory', path: '/tmp/local-market' }, installLocation: '/tmp/local-market' },
  }, null, 2)}\n`);
  put(home, 'plugins/installed_plugins.json', `${JSON.stringify({
    version: 2,
    plugins: { 'demo@official': [{ scope: 'user', installPath: path.join(home, 'plugins/cache/market/plugin'), version: '1.0.0' }] },
  }, null, 2)}\n`);
  put(home, 'agents/a.md', 'agent\n');
  put(home, 'commands/c.md', 'command\n');
  put(home, 'output-styles/o.md', 'style\n');
  put(home, 'rules/r.md', 'rule\n');
  put(home, 'hooks/guard.sh', '#!/bin/sh\nexit 0\n', 0o755);
  put(home, 'workflows/w.md', 'workflow\n');
  put(home, 'routines/ro.md', 'routine\n');
  put(home, 'themes/t.json', '{"name":"t"}\n');
  put(home, 'plugins/marketplaces/official/plugin.txt', 'marketplace\n');
  put(home, 'plugins/cache/market/plugin/README.md', 'cache\n');
  put(home, 'skills/own/k.md', 'skill\n');
  put(home, 'skills/synced/s.md', 'synced\n');
  put(home, 'plugins/synced/org_acct/s.md', 'synced\n');
  put(home, 'projects/p1/memory/m1.md', MEMORY_SOURCE);
  put(home, 'projects/p1/memory/nested/m2.md', '---\nmetadata:\n\toriginSessionId: 7f9c-legacy\n---\nbody\n');
  put(home, 'projects/p1/session.jsonl', '{"sessionId":"7f9c-legacy"}\n');
  put(home, '.claude.json', '{"userID":"user-legacy","accountUuid":"acct-legacy","organizationUuid":"org-legacy"}\n');
  put(home, 'history.jsonl', '{"userID":"user-legacy"}\n');
  put(home, 'plugins/store/built.json', '{"enabled":true}\n');
  put(home, 'plugins/plugin-directory-cache-v2.json', '{}\n');
}

function walk(root, relative = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(`${child}/`, ...walk(root, child));
    else out.push(child);
  }
  return out;
}

function readAll(root) {
  return walk(root).filter(item => !item.endsWith('/')).map(relative => ({
    relative, buffer: fs.readFileSync(path.join(root, relative)),
  }));
}

function expectShipped(account) {
  for (const relative of SHIPPED) {
    assert.ok(fs.existsSync(path.join(account, relative)), `${relative} 应该拷到`);
  }
}

async function copy(defaultHome, account, extra = {}) {
  return inheritClaudeSettings({ inherit: true, defaultDirectory: defaultHome, targetDirectory: account, ...extra });
}

test('新号：白名单每份都拷到、逐字节一样、没有链接，默认目录删掉以后照样读得出来', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  assert.equal(await copy(defaultHome, account), '');
  expectShipped(account);
  for (const relative of SHIPPED.filter(item => !item.startsWith('plugins/known') && !item.startsWith('plugins/installed'))) {
    const expected = relative.endsWith('.md') && relative.startsWith('projects/')
      ? fs.readFileSync(path.join(defaultHome, relative), 'utf8')
        .split('\n').filter(line => !/^\s*originSessionId:/.test(line)).join('\n')
      : null;
    if (expected === null) {
      assert.ok(fs.readFileSync(path.join(account, relative)).equals(fs.readFileSync(path.join(defaultHome, relative))), relative);
    } else {
      assert.equal(fs.readFileSync(path.join(account, relative), 'utf8'), expected);
    }
  }
  const listings = walk(account).filter(item => !item.endsWith('/'));
  for (const relative of listings) assert.ok(!fs.lstatSync(path.join(account, relative)).isSymbolicLink(), relative);
  assert.ok(hasManifest(account));
  fs.rmSync(defaultHome, { recursive: true, force: true });
  for (const relative of listings) assert.ok(fs.statSync(path.join(account, relative)).size >= 0, relative);
});

test('新号：不把老号的指纹、uuid、会话号、默认目录路径带过去；清单外的一份都不在', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  await copy(defaultHome, account);
  const files = readAll(account);
  for (const needle of ['7f9c-legacy', 'user-legacy', 'acct-legacy', 'org-legacy', defaultHome]) {
    for (const file of files) {
      assert.ok(!file.buffer.includes(Buffer.from(needle)), `${file.relative} 里不该有 ${needle}`);
    }
  }
  for (const relative of ['.claude.json', 'history.jsonl', 'plugins/synced/org_acct/s.md', 'skills/synced/s.md', 'plugins/store/built.json', 'plugins/plugin-directory-cache-v2.json', 'projects/p1/session.jsonl']) {
    assert.ok(!fs.existsSync(path.join(account, relative)), `${relative} 不该在号里`);
  }
});

test('记忆：frontmatter 里的 originSessionId 整行去掉，别的一字不差；正文里的不动；memory 外的不动', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  await copy(defaultHome, account);
  assert.equal(fs.readFileSync(path.join(account, 'projects/p1/memory/m1.md'), 'utf8'),
    '---\nname: m1\nmetadata:\n---\n正文里也有一句 originSessionId: 要留着\n');
  assert.equal(fs.readFileSync(path.join(account, 'projects/p1/memory/nested/m2.md'), 'utf8'),
    '---\nmetadata:\n---\nbody\n');
  assert.ok(!fs.existsSync(path.join(account, 'projects/p1/session.jsonl')));
});

test('插件两份 json：默认目录开头换成号目录，别处的路径不动；Windows 写法也换得掉', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  await copy(defaultHome, account);
  const known = JSON.parse(fs.readFileSync(path.join(account, 'plugins/known_marketplaces.json'), 'utf8'));
  assert.equal(known.official.installLocation, path.join(account, 'plugins/marketplaces/official'));
  assert.equal(known.local.installLocation, '/tmp/local-market');
  const installed = JSON.parse(fs.readFileSync(path.join(account, 'plugins/installed_plugins.json'), 'utf8'));
  assert.equal(installed.plugins['demo@official'][0].installPath, path.join(account, 'plugins/cache/market/plugin'));
});

test('Windows 写法：反斜杠、盘符大小写不同都认；换不掉的不写、记失败', () => {
  assert.equal(pathPrefix('C:\\Users\\Sample\\.claude\\plugins', 'c:\\users\\sample\\.claude', true), '\\plugins');
  assert.equal(pathPrefix('c:/Profiles/SAMPLE/.claude/plugins', 'C:\\Profiles\\Sample\\.claude', true), '/plugins');
  assert.equal(pathPrefix('D:\\Users\\sample\\.claude\\x', 'C:\\Users\\sample\\.claude', true), null);
  assert.equal(pathPrefix('/home/sample/.claude-extra', '/home/sample/.claude', false), null);
  const text = JSON.stringify({ installPath: 'C:\\Users\\Sample\\.claude\\plugins\\cache\\a' });
  assert.equal(JSON.parse(rewriteJsonPaths(text, 'c:\\users\\sample\\.claude', 'D:\\accts\\account-a', true)).installPath,
    'D:\\accts\\account-a\\plugins\\cache\\a');
});

test('再拷一次：默认改了换新；号自己改了不盖；号自己删了不拷回；默认删了照留；号自己有没动', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  assert.equal(await copy(defaultHome, account), '');

  put(defaultHome, 'CLAUDE.md', '# 改过的说明\n');
  put(account, 'agents/a.md', 'agent 改过\n');
  put(defaultHome, 'agents/a.md', 'agent 默认也改\n');
  fs.rmSync(path.join(account, 'commands/c.md'));
  fs.rmSync(path.join(defaultHome, 'rules/r.md'));
  put(defaultHome, 'themes/t.json', '{"name":"t2"}\n');
  put(account, 'themes/t.json', '{"name":"std"}\n');

  const warning = await copy(defaultHome, account);
  assert.equal(fs.readFileSync(path.join(account, 'CLAUDE.md'), 'utf8'), '# 改过的说明\n');
  assert.equal(fs.readFileSync(path.join(account, 'agents/a.md'), 'utf8'), 'agent 改过\n');
  assert.ok(!fs.existsSync(path.join(account, 'commands/c.md')));
  assert.ok(fs.existsSync(path.join(account, 'rules/r.md')));
  assert.equal(fs.readFileSync(path.join(account, 'themes/t.json'), 'utf8'), '{"name":"std"}\n');
  assert.match(warning, /这个号自己改过/);
  assert.match(warning, /这个号自己删了/);
});

test('号里自己把那份连目录一起删了，再拷一次：不拷回，也不建回空目录', async (t) => {
  const { defaultHome, account } = workspace(t);
  put(defaultHome, 'agents/a.md', 'agent\n');
  put(defaultHome, 'skills/s/SKILL.md', 'skill\n');
  fs.mkdirSync(account, { recursive: true });
  assert.equal(await copy(defaultHome, account), '');
  fs.rmSync(path.join(account, 'agents'), { recursive: true });
  fs.rmSync(path.join(account, 'skills'), { recursive: true });
  const warning = await copy(defaultHome, account);
  assert.deepEqual(walk(account), [MANIFEST]);
  assert.match(warning, /这个号自己删了/);
});

test('号里连目录删了的那份：查完目录不在、读目标之前那个目录被换成链到号外的链接，号外那份不读', async (t) => {
  const { root, defaultHome, account } = workspace(t);
  put(defaultHome, 'agents/a.md', 'agent\n');
  fs.mkdirSync(account, { recursive: true });
  assert.equal(await copy(defaultHome, account), '');
  fs.rmSync(path.join(account, 'agents'), { recursive: true });
  const outside = path.join(root, 'outside-agents');
  put(outside, 'a.md', 'agent\n');
  const agents = path.join(account, 'agents');
  const throughLink = file => path.resolve(String(file)).startsWith(`${agents}${path.sep}`);
  const originalLstat = fs.promises.lstat;
  const originalReadFile = fs.promises.readFile;
  let swapped = false;
  const touched = [];
  fs.promises.lstat = async (file, ...rest) => {
    if (throughLink(file)) touched.push(`lstat ${file}`);
    try {
      return await originalLstat.call(fs.promises, file, ...rest);
    } catch (error) {
      if (String(file) === agents && error.code === 'ENOENT' && !swapped) {
        swapped = true;
        fs.symlinkSync(outside, agents, 'dir');
      }
      throw error;
    }
  };
  fs.promises.readFile = async (file, ...rest) => {
    if (throughLink(file)) touched.push(`readFile ${file}`);
    return originalReadFile.call(fs.promises, file, ...rest);
  };
  t.after(() => { fs.promises.lstat = originalLstat; fs.promises.readFile = originalReadFile; });
  const warning = await copy(defaultHome, account);
  fs.promises.lstat = originalLstat;
  fs.promises.readFile = originalReadFile;
  assert.equal(swapped, true, '查目录那一刻目录不在，查完就换成了链接');
  assert.deepEqual(touched, [], '没经那个链接碰号外的文件');
  assert.deepEqual(walk(outside), ['a.md'], '号外那边没多东西');
  assert.equal(fs.readFileSync(path.join(outside, 'a.md'), 'utf8'), 'agent\n');
  assert.match(warning, /这个号自己删了/);
});

test('清单里没记、号里有一样的内容：记进清单，不算这个号自己有', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  await copy(defaultHome, account);
  const manifest = path.join(account, MANIFEST);
  const saved = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  delete saved.files['workflows/w.md'];
  fs.writeFileSync(manifest, `${JSON.stringify(saved, null, 2)}\n`);
  assert.equal(await copy(defaultHome, account), '');
  const after = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.ok(after.files['workflows/w.md']);
});

test('清单读不了：整个不拷，号里一份不动', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  fs.writeFileSync(path.join(account, MANIFEST), '{坏掉的');
  assert.match(await copy(defaultHome, account), /拷过的记录读不了/);
  assert.deepEqual(walk(account).filter(item => !item.endsWith('/')), [MANIFEST]);
});

test('号里 projects 是链到默认号 projects 的链接：记忆一份都不写进默认那边，记失败', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  fs.symlinkSync(path.join(defaultHome, 'projects'), path.join(account, 'projects'), 'dir');
  const before = walk(defaultHome);
  const warning = await copy(defaultHome, account);
  assert.deepEqual(walk(defaultHome), before);
  assert.match(warning, /项目的记忆里/);
  assert.match(warning, /没拷成/);
});

test('默认那边白名单里放链接：不拷、不跟进去，记「是链接」', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  fs.symlinkSync(path.join(defaultHome, 'agents/a.md'), path.join(defaultHome, 'agents/link.md'), 'file');
  const warning = await copy(defaultHome, account);
  assert.ok(!fs.existsSync(path.join(account, 'agents/link.md')));
  assert.match(warning, /是链接，没拷/);
});

test('hooks 里 0o755 的脚本拷过去还是 0o755', { skip: process.platform === 'win32' }, async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  await copy(defaultHome, account);
  assert.equal(fs.statSync(path.join(account, 'hooks/guard.sh')).mode & 0o777, 0o755);
});

test('写第三份时出错：记失败、后面的照拷；再拷一次补齐，已经写的几份记进清单', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  const original = atomicFile.atomicWrite;
  let calls = 0;
  atomicFile.atomicWrite = (...args) => {
    calls += 1;
    if (calls === 3) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return original(...args);
  };
  t.after(() => { atomicFile.atomicWrite = original; });
  const warning = await copy(defaultHome, account);
  assert.match(warning, /盘满了/);
  const missing = SHIPPED.filter(relative => !fs.existsSync(path.join(account, relative)));
  assert.equal(missing.length, 1);
  atomicFile.atomicWrite = original;
  assert.equal(await copy(defaultHome, account), '');
  expectShipped(account);
  const manifest = JSON.parse(fs.readFileSync(path.join(account, MANIFEST), 'utf8'));
  for (const relative of SHIPPED) assert.ok(manifest.files[relative], `${relative} 该记进清单`);
});

test('拷前拷后默认号目录一个字都没动、没多也没少', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  const snapshot = () => walk(defaultHome).map(relative => {
    const file = path.join(defaultHome, relative);
    const stat = fs.statSync(file);
    return `${relative}:${stat.mtimeMs}:${stat.size}`;
  });
  const before = snapshot();
  await copy(defaultHome, account);
  assert.deepEqual(snapshot(), before);
});

test('不勾、没有目标目录：号文件夹一份都没多，清单也不写', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  assert.equal(await inheritClaudeSettings({ inherit: false, defaultDirectory: defaultHome, targetDirectory: account }), '');
  assert.equal(await inheritClaudeSettings({ inherit: true, defaultDirectory: defaultHome, targetDirectory: null }), '');
  assert.deepEqual(walk(account), []);
  assert.equal(hasManifest(account), false);
  const missing = path.join(defaultHome, 'no-account');
  assert.equal(await inheritClaudeSettings({ inherit: true, defaultDirectory: defaultHome, targetDirectory: missing }), '');
  assert.equal(fs.existsSync(missing), false);
});

test('inheritOption：只认 claude 账号登录，带了不是 true 或没有账号直接拒', () => {
  assert.deepEqual(inheritOption({ provider: 'claude', authType: 'oauth', claudeAccountId: 'new', inheritClaudeSettings: true }), { inheritClaudeSettings: true });
  assert.deepEqual(inheritOption({ provider: 'claude', authType: 'oauth' }), {});
  assert.throws(() => inheritOption({ provider: 'claude', authType: 'oauth', claudeAccountId: 'a', inheritClaudeSettings: 'yes' }), /inheritClaudeSettings must be true/);
  assert.throws(() => inheritOption({ provider: 'pi', authType: 'oauth', claudeAccountId: 'a', inheritClaudeSettings: true }), /Claude account login/);
  assert.throws(() => inheritOption({ provider: 'claude', authType: 'oauth', inheritClaudeSettings: true }), /requires a Claude account/);
});

test('路径前缀：默认目录自己、目录名只是同开头都不算', () => {
  assert.equal(pathPrefix('/home/sample/.claude', '/home/sample/.claude', false), '');
  assert.equal(pathPrefix('/home/sample/.claude/plugins/x', '/home/sample/.claude', false), '/plugins/x');
  assert.equal(pathPrefix('/home/sample/.claude-x', '/home/sample/.claude', false), null);
});
test('枚举时有一段读不了：记失败、别的照拷', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  const original = fs.promises.readdir;
  fs.promises.readdir = async (target, options) => {
    if (String(target).replaceAll('\\', '/').endsWith('/agents')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return original.call(fs.promises, target, options);
  };
  t.after(() => { fs.promises.readdir = original; });
  const warning = await copy(defaultHome, account);
  assert.match(warning, /没拷成/);
  assert.match(warning, /没权限读/);
  assert.ok(fs.existsSync(path.join(account, 'settings.json')), '别的照拷');
  assert.ok(!fs.existsSync(path.join(account, 'agents/a.md')), '读不了的那段没拷');
});

test('清单没写成：不报登录失败，拷贝结果和记录没写成都说得出来', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  const original = atomicFile.atomicWrite;
  atomicFile.atomicWrite = (handle, file, ...rest) => {
    if (String(file).endsWith(MANIFEST)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return original(handle, file, ...rest);
  };
  t.after(() => { atomicFile.atomicWrite = original; });
  const warning = await copy(defaultHome, account);
  assert.match(warning, /记录没写成/);
  expectShipped(account);
});

test('清单里有一条坏的：整次不拷，这个号一份都没动', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  put(account, MANIFEST, JSON.stringify({ version: 1, files: { 'settings.json': 'zzz' } }));
  const before = walk(account);
  const warning = await copy(defaultHome, account);
  assert.match(warning, /记录读不了/);
  assert.deepEqual(walk(account), before);
});

test('默认号 projects 下某个项目是链接：记「是链接」，不跟进去', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.renameSync(path.join(defaultHome, 'projects/p1'), path.join(defaultHome, 'projects/p1-real'));
  fs.symlinkSync(path.join(defaultHome, 'projects/p1-real'), path.join(defaultHome, 'projects/p1'), 'dir');
  fs.mkdirSync(account, { recursive: true });
  const warning = await copy(defaultHome, account);
  assert.match(warning, /是链接/);
  assert.ok(!fs.existsSync(path.join(account, 'projects/p1/memory/m1.md')), '链接那头不进');
});

test('号里先有清单没记、内容又不一样的一份：不动，回一句这个号自己有', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  put(account, 'settings.json', '{"theme":"mine"}\n');
  const warning = await copy(defaultHome, account);
  assert.equal(fs.readFileSync(path.join(account, 'settings.json'), 'utf8'), '{"theme":"mine"}\n');
  assert.match(warning, /这个号自己有/);
});

test('号里那份是链接：链接和它指的那份都不动', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  put(account, 'agents/real.md', 'mine\n');
  fs.symlinkSync(path.join(account, 'agents/real.md'), path.join(account, 'agents/a.md'), 'file');
  const warning = await copy(defaultHome, account);
  assert.equal(fs.readFileSync(path.join(account, 'agents/real.md'), 'utf8'), 'mine\n');
  assert.ok(fs.lstatSync(path.join(account, 'agents/a.md')).isSymbolicLink());
  assert.match(warning, /这个号自己有/);
});

test('号里那份换成链接、链接目标内容跟清单记的一样：默认改了也不替换这个链接', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  await copy(defaultHome, account);
  const linked = path.join(account, 'agents/a.md');
  const target = path.join(account, 'agents/real.md');
  put(account, 'agents/real.md', fs.readFileSync(linked, 'utf8'));
  fs.rmSync(linked);
  fs.symlinkSync(target, linked, 'file');
  put(defaultHome, 'agents/a.md', 'agent changed\n');
  const warning = await copy(defaultHome, account);
  assert.ok(fs.lstatSync(linked).isSymbolicLink(), '号里那份还是链接');
  assert.equal(fs.readFileSync(target, 'utf8'), 'agent\n');
  assert.match(warning, /这个号自己有/);
});

test('默认号某个项目的 memory 链到默认目录外：不拷、记「是链接，没拷」', async (t) => {
  const { root, defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.renameSync(path.join(defaultHome, 'projects/p1/memory'), path.join(root, 'outside-memory'));
  fs.symlinkSync(path.join(root, 'outside-memory'), path.join(defaultHome, 'projects/p1/memory'), 'dir');
  const outsideReal = fs.realpathSync(path.join(root, 'outside-memory'));
  assert.equal(fs.realpathSync(path.join(defaultHome, 'projects/p1/memory')), outsideReal);
  const distance = path.relative(fs.realpathSync(defaultHome), outsideReal);
  assert.ok(distance.startsWith('..') || path.isAbsolute(distance), '样本真在源目录外');
  fs.mkdirSync(account, { recursive: true });
  const warning = await copy(defaultHome, account);
  assert.ok(!fs.existsSync(path.join(account, 'projects/p1/memory/m1.md')), '外头那份不进');
  assert.match(warning, /是链接，没拷/);
});

test('插件 json 里一个值中间夹着默认目录：这份不写、记没拷成', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  put(defaultHome, 'plugins/installed_plugins.json', `${JSON.stringify({
    version: 2, plugins: { 'demo@official': [{ scope: 'user', note: `--root ${defaultHome}/nested` }] },
  }, null, 2)}\n`);
  fs.mkdirSync(account, { recursive: true });
  const warning = await copy(defaultHome, account);
  assert.ok(!fs.existsSync(path.join(account, 'plugins/installed_plugins.json')), '换不掉的这份不写');
  assert.match(warning, /没拷成/);
});

test('拷到第二份时取消：号里正好两份、清单记了这两份、提示只拷了一部分；再拷一次补齐', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  const controller = new AbortController();
  const original = atomicFile.atomicWrite;
  let calls = 0;
  atomicFile.atomicWrite = (...args) => {
    const result = original(...args);
    calls += 1;
    if (calls === 2) controller.abort();
    return result;
  };
  t.after(() => { atomicFile.atomicWrite = original; });
  const warning = await copy(defaultHome, account, { signal: controller.signal });
  assert.match(warning, /只拷了一部分（2 份）/);
  assert.equal(walk(account).filter(relative => !relative.endsWith('/') && relative !== MANIFEST).length, 2);
  const manifest = JSON.parse(fs.readFileSync(path.join(account, MANIFEST), 'utf8'));
  assert.equal(Object.keys(manifest.files).length, 2, '已写的两份记进清单');
  atomicFile.atomicWrite = original;
  assert.equal(await copy(defaultHome, account), '');
  expectShipped(account);
});

test('默认号 skills 本身是链接：一个技能都不拷、记「是链接」', async (t) => {
  const { root, defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.renameSync(path.join(defaultHome, 'skills'), path.join(root, 'skills-outside'));
  fs.symlinkSync(path.join(root, 'skills-outside'), path.join(defaultHome, 'skills'), 'dir');
  const outsideSkills = path.relative(fs.realpathSync(defaultHome), fs.realpathSync(path.join(root, 'skills-outside')));
  assert.ok(outsideSkills.startsWith('..') || path.isAbsolute(outsideSkills), '样本真在源目录外');
  fs.mkdirSync(account, { recursive: true });
  const warning = await copy(defaultHome, account);
  assert.ok(!fs.existsSync(path.join(account, 'skills/own/k.md')), '链接那头不进');
  assert.equal(walk(account).filter(relative => relative.startsWith('skills/')).length, 0);
  assert.match(warning, /是链接/);
});

test('默认号 plugins 本身是链接：插件那几份一个都不拷、记「是链接」', async (t) => {
  const { root, defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.renameSync(path.join(defaultHome, 'plugins'), path.join(root, 'plugins-outside'));
  fs.symlinkSync(path.join(root, 'plugins-outside'), path.join(defaultHome, 'plugins'), 'dir');
  const outsidePlugins = path.relative(fs.realpathSync(defaultHome), fs.realpathSync(path.join(root, 'plugins-outside')));
  assert.ok(outsidePlugins.startsWith('..') || path.isAbsolute(outsidePlugins), '样本真在源目录外');
  fs.mkdirSync(account, { recursive: true });
  const warning = await copy(defaultHome, account);
  assert.ok(!fs.existsSync(path.join(account, 'plugins/installed_plugins.json')), '穿透链接的那份不拷');
  assert.equal(walk(account).filter(relative => relative.startsWith('plugins/')).length, 0);
  assert.match(warning, /是链接/);
});

test('第一份还在读的时候就取消：号里一份都没多、记录也没写、回一句一份都没动', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  const controller = new AbortController();
  const original = fs.promises.readFile;
  fs.promises.readFile = async (file, ...rest) => {
    const result = await original.call(fs.promises, file, ...rest);
    if (path.resolve(String(file)).startsWith(path.resolve(defaultHome))) controller.abort();
    return result;
  };
  t.after(() => { fs.promises.readFile = original; });
  const warning = await copy(defaultHome, account, { signal: controller.signal });
  fs.promises.readFile = original;
  assert.deepEqual(walk(account), [], '一份都没写、记录也没写');
  assert.match(warning, /一份都没动/);
});

const CANCEL_WAITS = ['readdir', 'lstat', 'realpath', 'readFile', 'mkdir'];

for (const wait of CANCEL_WAITS) {
  test(`首份写下去之前每个等待点取消（${wait}）：号里一份不多（目录也算）、没清单、回「一份都没动」`, async (t) => {
    const { defaultHome, account } = workspace(t);
    put(defaultHome, 'agents/a.md', 'agent\n');
    put(defaultHome, 'agents/sub/b.md', 'b\n');
    fs.mkdirSync(account, { recursive: true });
    const controller = new AbortController();
    const original = fs.promises[wait];
    let aborted = false;
    fs.promises[wait] = async (...args) => {
      const result = await original.apply(fs.promises, args);
      if (!aborted) { aborted = true; controller.abort(); }
      return result;
    };
    t.after(() => { fs.promises[wait] = original; });
    const warning = await copy(defaultHome, account, { signal: controller.signal });
    assert.deepEqual(walk(account), [], '号里一份都没多（目录也算）');
    assert.equal(hasManifest(account), false, '清单没写');
    assert.match(warning, /一份都没动/);
  });
}

test('检查第一份目标时取消（退回 B5 的反例形状）：一份不写、清单不写、回「一份都没动」', async (t) => {
  const { defaultHome, account } = workspace(t);
  put(defaultHome, 'settings.json', '{"theme":"fixture"}\n');
  fs.mkdirSync(account, { recursive: true });
  const controller = new AbortController();
  const original = fs.promises.lstat;
  const firstTarget = path.join(account, 'settings.json');
  let hit = 0;
  fs.promises.lstat = async (file, ...rest) => {
    if (String(file) === firstTarget && !hit) { hit += 1; controller.abort(); }
    return original.call(fs.promises, file, ...rest);
  };
  t.after(() => { fs.promises.lstat = original; });
  const warning = await copy(defaultHome, account, { signal: controller.signal });
  assert.equal(hit, 1, '取消点落在检查第一份目标上');
  assert.deepEqual(walk(account), [], '号里一份都没多（目录也算）');
  assert.equal(hasManifest(account), false, '清单没写');
  assert.match(warning, /一份都没动/);
});

test('首份目录还没建就取消：连目录都不建（一次 mkdir 都不该有）', async (t) => {
  const { defaultHome, account } = workspace(t);
  put(defaultHome, 'agents/a.md', 'agent\n');
  fs.mkdirSync(account, { recursive: true });
  const controller = new AbortController();
  const agents = path.join(account, 'agents');
  const originalLstat = fs.promises.lstat;
  const originalMkdir = fs.promises.mkdir;
  let mkdirCalls = 0;
  fs.promises.lstat = async (file, ...rest) => {
    try {
      return await originalLstat.call(fs.promises, file, ...rest);
    } catch (error) {
      if (String(file) === agents && error.code === 'ENOENT') controller.abort();
      throw error;
    }
  };
  fs.promises.mkdir = async (...args) => { mkdirCalls += 1; return originalMkdir.apply(fs.promises, args); };
  t.after(() => { fs.promises.lstat = originalLstat; fs.promises.mkdir = originalMkdir; });
  const warning = await copy(defaultHome, account, { signal: controller.signal });
  assert.equal(mkdirCalls, 0, '目录还没建就取消了，一次 mkdir 都不该有');
  assert.deepEqual(walk(account), [], '号里一份都没多（目录也算）');
  assert.equal(hasManifest(account), false, '清单没写');
  assert.match(warning, /一份都没动/);
});

test('枚举的时候就取消：清单也不写、号里一份都没多', async (t) => {
  const { defaultHome, account } = workspace(t);
  fillDefault(defaultHome);
  fs.mkdirSync(account, { recursive: true });
  const controller = new AbortController();
  const original = fs.promises.readdir;
  fs.promises.readdir = async (directory, ...rest) => {
    const result = await original.call(fs.promises, directory, ...rest);
    if (path.resolve(String(directory)).startsWith(path.resolve(defaultHome))) controller.abort();
    return result;
  };
  t.after(() => { fs.promises.readdir = original; });
  const warning = await copy(defaultHome, account, { signal: controller.signal });
  fs.promises.readdir = original;
  assert.deepEqual(walk(account), [], '枚举期间取消 ⇒ 什么都不写');
  assert.match(warning, /一份都没动/);
});

for (const cancel of [false, true]) {
  test(`号里只一份、跟默认那份一样、还没清单，读目标那步${cancel ? '取消：照停下收尾，不写清单、回「一份都没动」' : '不取消：照记清单、没有取消句'}`, async (t) => {
    const { defaultHome, account } = workspace(t);
    put(defaultHome, 'agents/a.md', 'same\n');
    const targetFile = put(account, 'agents/a.md', 'same\n');
    const controller = new AbortController();
    const original = fs.promises.readFile;
    let reads = 0;
    fs.promises.readFile = async (file, ...rest) => {
      const result = await original.call(fs.promises, file, ...rest);
      if (String(file) === targetFile) {
        reads += 1;
        if (cancel) controller.abort();
      }
      return result;
    };
    t.after(() => { fs.promises.readFile = original; });
    const warning = await copy(defaultHome, account, { signal: controller.signal });
    fs.promises.readFile = original;
    assert.equal(reads, 1, '取消点落在读目标那一步');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'same\n');
    if (cancel) {
      assert.deepEqual(walk(account), ['agents/', 'agents/a.md'], '号里只有原来那份');
      assert.equal(hasManifest(account), false, '清单没写');
      assert.match(warning, /一份都没动/);
    } else {
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(account, MANIFEST), 'utf8')).files), ['agents/a.md']);
      assert.equal(warning, '');
    }
  });
}

test('号里自己连目录删了的那份，检查目标所在目录时取消：不建目录、清单原样、回「一份都没动」', async (t) => {
  const { defaultHome, account } = workspace(t);
  put(defaultHome, 'agents/a.md', 'agent\n');
  fs.mkdirSync(account, { recursive: true });
  assert.equal(await copy(defaultHome, account), '');
  fs.rmSync(path.join(account, 'agents'), { recursive: true });
  const before = fs.readFileSync(path.join(account, MANIFEST));
  const controller = new AbortController();
  const original = fs.promises.lstat;
  const agents = path.join(account, 'agents');
  let hit = 0;
  fs.promises.lstat = async (file, ...rest) => {
    if (String(file) === agents) { hit += 1; controller.abort(); }
    return original.call(fs.promises, file, ...rest);
  };
  t.after(() => { fs.promises.lstat = original; });
  const warning = await copy(defaultHome, account, { signal: controller.signal });
  fs.promises.lstat = original;
  assert.equal(hit, 1, '取消点落在检查目标所在目录那一步');
  assert.deepEqual(walk(account), [MANIFEST], '删掉的目录没被建回来');
  assert.deepEqual(fs.readFileSync(path.join(account, MANIFEST)), before, '清单没重写');
  assert.match(warning, /一份都没动/);
});

test('两份都拷完、最后一份写完才取消：照记清单、不说只拷了一部分', async (t) => {
  const { defaultHome, account } = workspace(t);
  put(defaultHome, 'agents/a.md', 'agent\n');
  put(defaultHome, 'commands/c.md', 'command\n');
  fs.mkdirSync(account, { recursive: true });
  const controller = new AbortController();
  const original = atomicFile.atomicWrite;
  let writes = 0;
  atomicFile.atomicWrite = (...args) => {
    const result = original(...args);
    writes += 1;
    if (writes === 2) controller.abort();
    return result;
  };
  t.after(() => { atomicFile.atomicWrite = original; });
  const warning = await copy(defaultHome, account, { signal: controller.signal });
  atomicFile.atomicWrite = original;
  assert.equal(writes, 3, '两份加清单');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(account, MANIFEST), 'utf8')).files).sort(), ['agents/a.md', 'commands/c.md']);
  assert.equal(warning, '');
});
