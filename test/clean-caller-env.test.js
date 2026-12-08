'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const OVERRIDES = ['CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'GH_CONFIG_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'];

test('a test process gets a fresh home of its own: nothing lands in the caller\'s home or config dirs, and the home is removed on exit', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-caller-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const caller = path.join(root, 'caller');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  const callerEnv = { HOME: path.join(caller, 'home'), USERPROFILE: path.join(caller, 'home') };
  for (const key of OVERRIDES) callerEnv[key] = path.join(caller, key);
  for (const dir of new Set(Object.values(callerEnv))) fs.mkdirSync(dir, { recursive: true });
  const script = `const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const claude = require('./kit/import/claudeHome')();
    fs.mkdirSync(path.join(claude, 'projects', 'work'), { recursive: true });
    fs.writeFileSync(path.join(claude, 'projects', 'work', 'session.jsonl'), '{}\\n');
    fs.mkdirSync(path.join(os.homedir(), '.pi', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(os.homedir(), '.pi', 'agent', 'models.json'), '{}\\n');
    console.log(JSON.stringify({ home: os.homedir(), claude, cf: process.env.CFFIXED_USER_HOME,
      left: ${JSON.stringify(OVERRIDES)}.filter(key => key in process.env) }));`;
  const child = spawnSync(process.execPath, ['--require', './test/clean-caller-env.js', '-e', script], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, ...callerEnv, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
  });
  assert.equal(child.status, 0, child.stderr);
  const seen = JSON.parse(child.stdout);
  assert.equal(path.dirname(seen.home), fs.realpathSync(tmp));
  assert.equal(seen.claude, path.join(seen.home, '.claude'));
  if (process.platform === 'darwin') assert.equal(seen.cf, seen.home);
  assert.deepEqual(seen.left, []);
  for (const dir of new Set(Object.values(callerEnv))) assert.deepEqual(fs.readdirSync(dir), [], dir);
  assert.equal(fs.existsSync(seen.home), false);
  assert.deepEqual(fs.readdirSync(tmp), []);
});
