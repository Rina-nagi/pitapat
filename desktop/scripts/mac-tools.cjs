const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const packageCandidate = require('./package-candidate.cjs');

function macTools({ evidence, cache, candidate, identity }) {
  if (process.platform !== 'darwin') throw new Error('Mac signing tools require macOS.');
  const home = os.userInfo().homedir;
  if (process.env.HOME !== home) throw new Error('Signing requires the real HOME, not test-run.');
  const env = {
    HOME: home, PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', DEBUG: 'electron-builder',
    TMPDIR: path.join(cache, 'tmp'), ELECTRON_BUILDER_CACHE: path.join(cache, 'builder-cache'),
    electron_config_cache: path.join(cache, 'electron-cache'), npm_config_cache: path.join(cache, 'npm-cache'),
    npm_config_devdir: path.join(cache, 'node-gyp'), ELECTRON_GYP_DIR: path.join(cache, 'electron-gyp'),
    XDG_CACHE_HOME: path.join(cache, 'xdg'), PYTHONDONTWRITEBYTECODE: '1',
  };
  if (packageCandidate(env) !== candidate) throw new Error('Signing requires the matching, committed, clean candidate.');
  const metadata = path.join(evidence, 'home-metadata');
  fs.mkdirSync(metadata, { mode: 0o700 });
  fs.mkdirSync(path.join(cache, 'tmp'), { recursive: true, mode: 0o700 });
  const guard = path.join(__dirname, 'mac-home-guard.py');
  let sequence = 0;
  function measure(args) {
    const result = spawnSync('python3', ['-B', guard, ...args], { env, encoding: 'utf8', timeout: 60_000 });
    if (result.stdout) console.log(result.stdout.trim());
    if (result.status !== 0 || result.error) {
      const error = new Error(`Home metadata guard failed: ${result.stderr || result.error || result.status}`);
      error.homeGuard = true;
      throw error;
    }
  }
  function begin(phase) {
    const name = `${String(++sequence).padStart(3, '0')}-${phase}`;
    const before = path.join(metadata, `${name}-before.json`);
    const after = path.join(metadata, `${name}-after.json`);
    const diff = path.join(metadata, `${name}-diff.json`);
    measure(['snapshot', before, identity.internalName, identity.appId]);
    return { name, before, after, diff };
  }
  function finish(phase) {
    measure(['snapshot', phase.after, identity.internalName, identity.appId]);
    measure(['compare', phase.before, phase.after, phase.diff, identity.internalName, identity.displayName, identity.appId]);
  }
  function run(phase, executable, args, timeout) {
    const measured = begin(phase);
    const log = path.join(evidence, `${measured.name}.log`);
    const limiter = path.resolve(__dirname, '../../bin/mousecrew-tool');
    const limitedArgs = ['timeout', String(Math.ceil(timeout / 1000)), executable, ...args];
    const command = [limiter, ...limitedArgs].map(value => JSON.stringify(value)).join(' ');
    console.log(`MAC_TOOL ${phase}: ${command}`);
    const started = Date.now();
    const result = spawnSync(limiter, limitedArgs, { env, encoding: 'utf8', timeout: timeout + 15_000, maxBuffer: 32 * 1024 * 1024 });
    const raw = `${result.stdout || ''}${result.stderr || ''}`;
    const output = executable === '/usr/bin/security'
      ? [...raw.matchAll(/"(Developer ID Application: [^"\n]+)"/g)].map(match => match[1]).join('\n')
      : raw.split('\n').map(line => {
        const redacted = line.replace(/\bidentityHash=\S+/g, 'identityHash=[omitted]');
        return redacted.startsWith('CDHash=') ? redacted : redacted.replace(/\b[A-Fa-f0-9]{40}\b/g, '[certificate-id-omitted]');
      }).join('\n');
    fs.writeFileSync(log, `测的版本：${candidate}；未提交改动：无\n${command}\n${output}\nstatus=${result.status} signal=${result.signal} duration_ms=${Date.now() - started}\n`, { flag: 'wx', mode: 0o600 });
    if (output) console.log(output.trim());
    finish(measured);
    if (result.status !== 0 || result.error) {
      const error = new Error(`${phase} failed: ${result.error?.message || `status ${result.status}, signal ${result.signal}`}`);
      error.stdout = result.stdout || '';
      error.stderr = result.stderr || '';
      error.commandTimedOut = result.status === 124 || result.error?.code === 'ETIMEDOUT';
      throw error;
    }
    return result;
  }
  function isTransient(error) {
    if (error.commandTimedOut) return false;
    return /timestamp service is not available|timed? out|timeout|could not connect|connection.*(?:lost|reset|refused)|network.*(?:unavailable|offline)|service unavailable|HTTP (?:429|50[0234])/i.test(`${error.message}\n${error.stdout}\n${error.stderr}`);
  }
  async function retry(phase, executable, args, timeout) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return run(`${phase}-${attempt}`, executable, args, timeout);
      } catch (error) {
        if (error.homeGuard || attempt === 3 || !isTransient(error)) throw error;
        console.log(`${phase}: transient service failure, retry ${attempt + 1}/3 in 60 seconds.`);
        await new Promise(resolve => setTimeout(resolve, 60_000));
      }
    }
  }
  return { run, retry, isTransient, begin, finish, env };
}

module.exports = macTools;
