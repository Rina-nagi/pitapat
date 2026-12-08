const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const prepareFactorySeats = require('../src/lib/factory-seats');
const perms = require('./permission-fixture');

const CONTENT = path.join(__dirname, '..', 'kit', 'seat');
const HISTORY = require('../kit/seat/factory-skill-fingerprints.json');
const OLD_ARCHITECT = fs.readFileSync(path.join(__dirname, 'fixtures', 'retired-architect-skill.md'));
const OLD_FRONTEND_AGENT = Buffer.from('interface:\n  display_name: "前端与 App 交付"\n  short_description: "从想法、风格与贴图走到可用 App，单个 agent 完成必要岗位工作"\n  default_prompt: "用 $frontend-builder 帮我把这个想法做成可用的 App，先主动引导设备、功能和风格选择，再按授权完成必要的设计、实现与验收。"\n');

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-skill-cleanup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const defaults = path.join(root, '工作区 with spaces');
  const skills = path.join(defaults, 'companion', '.agents', 'skills');
  const warnings = [];
  return { root, defaults, skills, warnings,
    start: (options = {}) => prepareFactorySeats(defaults, null, { warn: text => warnings.push(text), ...options }) };
}

function put(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function assertRegistered(directory, history, relative = '') {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) assertRegistered(file, history, name);
    else if (entry.isFile()) {
      const fingerprint = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      assert.ok(history[name]?.includes(fingerprint),
        `${name} 的这个出厂版本未登记：加进 kit/seat/factory-skill-fingerprints.json，旧指纹别删`);
    }
  }
}

test('every shipped skill file version is registered before it can later be retired', t => {
  assertRegistered(path.join(CONTENT, 'skills'), HISTORY);
  for (const [name, hashes] of Object.entries(HISTORY)) {
    assert.ok(name.split('/').length >= 2 && !name.includes('\\') && !path.posix.isAbsolute(name));
    assert.ok(name.split('/').every(part => part && part !== '.' && part !== '..'));
    assert.ok(hashes.length > 0);
    for (const hash of hashes) assert.match(hash, /^[a-f0-9]{64}$/);
  }
  const r = rig(t);
  const factory = path.join(r.root, 'factory');
  const file = put(path.join(factory, 'mousecrew-coder', 'SKILL.md'),
    fs.readFileSync(path.join(CONTENT, 'skills', 'mousecrew-coder', 'SKILL.md')));
  assertRegistered(factory, HISTORY);
  fs.writeFileSync(file, 'changed version\n');
  assert.throws(() => assertRegistered(factory, HISTORY), /mousecrew-coder\/SKILL.md.*未登记/);
  fs.rmSync(file);
  put(path.join(factory, 'mousecrew-fresh', 'references', 'new.md'), 'new file\n');
  assert.throws(() => assertRegistered(factory, HISTORY), /mousecrew-fresh\/references\/new.md.*未登记/);
});

test('startup removes an earliest shipped role skill and its empty directory, repeatably', t => {
  const r = rig(t);
  const target = put(path.join(r.skills, 'architect', 'SKILL.md'), OLD_ARCHITECT);
  assert.deepEqual(fs.readFileSync(target), OLD_ARCHITECT);
  r.start();
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(path.dirname(target)), false);
  r.start();
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(r.warnings, []);
});

test('retired nested factory files remove only empty ancestor directories', t => {
  const r = rig(t);
  const file = put(path.join(r.skills, 'frontend-builder', 'agents', 'openai.yaml'), OLD_FRONTEND_AGENT);
  r.start();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(r.skills, 'frontend-builder')), false);
  put(file, OLD_FRONTEND_AGENT);
  const personal = put(path.join(r.skills, 'frontend-builder', 'notes', 'my.md'), 'my note\n');
  r.start();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  assert.equal(fs.readFileSync(personal, 'utf8'), 'my note\n');
  assert.deepEqual(fs.readdirSync(path.join(r.skills, 'frontend-builder')), ['notes']);
});

test('one changed byte keeps a retired skill untouched', t => {
  const r = rig(t);
  const changed = Buffer.from(OLD_ARCHITECT);
  changed[changed.length - 1] ^= 1;
  const target = put(path.join(r.skills, 'architect', 'SKILL.md'), changed);
  r.start();
  assert.deepEqual(fs.readFileSync(target), changed);
});

test('an installed factory version is cleaned on the next startup after its skill or file is withdrawn', t => {
  const r = rig(t);
  const contentRoot = path.join(r.root, 'factory');
  fs.cpSync(CONTENT, contentRoot, { recursive: true });
  r.start({ contentRoot });
  const retiredSkill = path.join(r.skills, 'mousecrew-coder');
  const retiredFile = path.join(r.skills, 'mousecrew-workflow', 'windows.md');
  const current = path.join(r.skills, 'mousecrew-workflow', 'SKILL.md');
  const currentBytes = fs.readFileSync(current);
  assert.ok(fs.existsSync(path.join(retiredSkill, 'SKILL.md')));
  assert.ok(fs.existsSync(retiredFile));
  fs.rmSync(path.join(contentRoot, 'skills', 'mousecrew-coder'), { recursive: true });
  fs.rmSync(path.join(contentRoot, 'skills', 'mousecrew-workflow', 'windows.md'));
  r.start({ contentRoot });
  assert.equal(fs.existsSync(retiredSkill), false);
  assert.equal(fs.existsSync(retiredFile), false);
  assert.deepEqual(fs.readFileSync(current), currentBytes);
  assert.deepEqual(r.warnings, []);
});

test('a retired skill file link and the identical factory bytes it points to both survive', t => {
  const r = rig(t);
  const external = put(path.join(r.root, 'external.md'), OLD_ARCHITECT);
  const target = path.join(r.skills, 'architect', 'SKILL.md');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(external, target);
  r.start();
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.deepEqual(fs.readFileSync(external), OLD_ARCHITECT);
});

for (const relative of ['.agents', '.agents/skills', '.agents/skills/architect', '.agents/skills/frontend-builder/agents']) {
  test(`retired cleanup refuses the linked directory chain at ${relative}`, t => {
    const r = rig(t);
    const linked = path.join(r.defaults, 'companion', relative);
    const external = path.join(r.root, 'external');
    const installedPath = relative.endsWith('/agents')
      ? path.join(r.skills, 'frontend-builder', 'agents', 'openai.yaml')
      : path.join(r.skills, 'architect', 'SKILL.md');
    const bytes = relative.endsWith('/agents') ? OLD_FRONTEND_AGENT : OLD_ARCHITECT;
    const target = put(path.join(external, path.relative(linked, installedPath)), bytes);
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(external, linked, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(fs.lstatSync(linked).isSymbolicLink(), true);
    r.start();
    assert.deepEqual(fs.readFileSync(target), bytes);
    assert.equal(fs.lstatSync(linked).isSymbolicLink(), true);
    assert.ok(r.warnings.some(text => text.includes(linked) && text.includes('symlink')));
  });
}

test('factory cleanup never visits other workspaces with identical retired files', t => {
  const r = rig(t);
  const targets = ['architect', 'frontend', 'backend', 'auditor', 'custom'].map(id =>
    put(path.join(r.defaults, id, '.agents', 'skills', 'architect', 'SKILL.md'), OLD_ARCHITECT));
  put(path.join(r.skills, 'architect', 'SKILL.md'), OLD_ARCHITECT);
  r.start();
  assert.equal(fs.existsSync(path.join(r.skills, 'architect')), false);
  for (const target of targets) assert.deepEqual(fs.readFileSync(target), OLD_ARCHITECT);
});

test('a real deletion permission failure warns without blocking sibling cleanup or startup', {
  skip: process.getuid?.() === 0,
}, t => {
  const r = rig(t);
  const blocked = put(path.join(r.skills, 'architect', 'SKILL.md'), OLD_ARCHITECT);
  const sibling = put(path.join(r.skills, 'frontend-builder', 'agents', 'openai.yaml'), OLD_FRONTEND_AGENT);
  perms.restricting(path.dirname(blocked), 0o555, 0o755, () => {
    assert.doesNotThrow(() => r.start());
    assert.deepEqual(fs.readFileSync(blocked), OLD_ARCHITECT);
    assert.ok(r.warnings.some(text => text.includes(blocked) && /EACCES|EPERM/.test(text)));
    assert.equal(fs.existsSync(sibling), false);
    assert.ok(fs.existsSync(path.join(r.skills, 'mousecrew-coder', 'SKILL.md')));
  });
});

test('an empty-directory deletion failure is warned and retried on the next startup', t => {
  const r = rig(t);
  const target = put(path.join(r.skills, 'architect', 'SKILL.md'), OLD_ARCHITECT);
  const original = fs.rmdirSync;
  const mock = t.mock.method(fs, 'rmdirSync', function (directory, ...args) {
    if (directory === path.dirname(target)) throw Object.assign(new Error('read only'), { code: 'EROFS' });
    return original.call(this, directory, ...args);
  });
  r.start();
  assert.equal(fs.existsSync(target), false);
  assert.ok(fs.existsSync(path.dirname(target)));
  assert.equal(r.warnings.filter(text => text.includes(target) && text.includes('EROFS')).length, 1);
  mock.mock.restore();
  r.start();
  assert.equal(fs.existsSync(path.dirname(target)), false);
});
