const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

async function main() {
  if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Windows only');
  const home = process.env.CHECK_HOME;
  const directory = process.env.CHECK_RESULT_DIR;
  const data = path.join(home, 'backend-data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 0, tokenFile: path.join(data, 'auth.json') }));
  fs.writeFileSync(path.join(data, 'agents.json'), JSON.stringify({ workspaces: [], agents: [{ id: 'windows-check', transport: 'remote' }] }));
  const child = spawn(process.execPath, ['bin/mousecrew-server.js', 'run', '--data-dir', data], { stdio: 'inherit', windowsHide: true });
  let closed = false;
  let startError;
  const exited = new Promise(resolve => {
    child.once('error', error => { startError = error; });
    child.once('close', code => { closed = true; resolve(code); });
  });
  let result = { ok: false, dataDirectory: data, pid: child.pid };
  try {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if (closed) throw startError || new Error(`Backend exited before healthz: ${await exited}`);
      const runtime = path.join(data, 'server.json');
      if (fs.existsSync(runtime)) {
        const record = JSON.parse(fs.readFileSync(runtime, 'utf8'));
        const response = await fetch(`http://127.0.0.1:${record.port}/healthz`, { signal: AbortSignal.timeout(5000) });
        const body = await response.json();
        result = { ...result, status: response.status, body };
        if (response.status !== 200 || body.ok !== true || body.agents !== 1) throw new Error('Unexpected health response or nonempty roster');
        result.ok = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!result.ok) throw new Error('Backend healthz deadline exceeded');
  } catch (error) {
    result.error = error.stack;
  } finally {
    if (!closed) {
      try {
        result.cleanup = execFileSync(path.join(process.env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8', timeout: 15000 });
      } catch (error) {
        result.cleanupError = error.message;
        result.ok = false;
      }
    }
    result.exitCode = await exited;
    fs.writeFileSync(path.join(directory, 'health.json'), JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
