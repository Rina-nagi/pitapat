import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { testElectron, testElectronEnv } from './test-electron.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.resolve(here, '../../..');
const output = process.argv[2], requested = process.argv.slice(3);
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute output directory');
const cases = requested.length ? requested : ['empty', 'filled', 'exceptions', 'local-files', 'remote-files', 'empty-editor', 'template-editor', 'base-editor', 'narrow', 'main-agent', 'not-main'];
mkdirSync(output, { recursive: true });
const scene = mkdtempSync(path.join(tmpdir(), 'workspace-docs-samples-'));
let backend, log;
try {
  await build({ entryPoints: [path.join(here, 'workspace-docs-sample.jsx')], bundle: true, format: 'esm', outfile: path.join(scene, 'app.js'), logLevel: 'silent', plugins: [{ name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } }] });
  cpSync(path.join(repo, 'desktop/renderer/public/assets'), path.join(scene, 'assets'), { recursive: true });
  writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src http://127.0.0.1:*;font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
  let connection, workspaceId, workDir, sourceHome;
  if (cases.includes('http')) {
    sourceHome = path.join(scene, 'backend-home'); const data = path.join(scene, 'backend-data'), claude = path.join(scene, 'claude');
    for (const dir of [sourceHome, data, claude]) mkdirSync(dir);
    workDir = path.join(sourceHome, 'test-workspace'); mkdirSync(workDir);
    for (const [name, content] of [['source.md', '# 第一段\n\n原文你好\n'], ['unreadable.md', 'private'], ['deleted.md', 'removed'], ['gbk.md', Buffer.from([0xc4, 0xe3, 0xba, 0xc3])]]) writeFileSync(path.join(sourceHome, name), content, name === 'unreadable.md' ? { mode: 0o000 } : {});
    writeFileSync(path.join(data, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 0, tokenFile: path.join(data, 'auth.json') }));
    log = openSync(path.join(scene, 'backend.log'), 'a');
    backend = spawn(process.execPath, ['bin/mousecrew-server.js', 'run', '--data-dir', data], { cwd: repo, env: testElectronEnv({ home: sourceHome, claudeConfig: claude, searchPath: process.env.PATH }), stdio: ['ignore', log, log] });
    for (let i = 0; i < 150; i++) {
      if (existsSync(path.join(data, 'server.json')) && existsSync(path.join(data, 'auth.json'))) {
        connection = { baseUrl: `http://127.0.0.1:${JSON.parse(readFileSync(path.join(data, 'server.json'))).port}`, token: JSON.parse(readFileSync(path.join(data, 'auth.json'))).token };
        if (await fetch(connection.baseUrl + '/healthz').then(r => r.ok).catch(() => false)) break;
      }
      if (backend.exitCode !== null) throw Error('Isolated backend exited before ready');
      await sleep(100);
    }
    if (!connection) throw Error('Isolated backend did not start');
    const created = await fetch(connection.baseUrl + '/api/workspaces', { method: 'POST', headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName: '说明书测试', workDir }) });
    if (created.status !== 201) throw Error('Cannot create test workspace: ' + created.status);
    workspaceId = (await created.json()).workspace.id;
  }
  for (const name of cases) {
    const run = mkdtempSync(path.join(scene, 'run-')), driver = path.join(run, 'driver.cjs');
    writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'workspace-docs-sample-driver.cjs'))})(${JSON.stringify({ scene, output, run, name, ...(name === 'http' ? { connection, workspaceId, workDir, sourceHome } : {}) })});`);
    const result = spawnSync(testElectron(), [driver], { env: testElectronEnv({ home: run }), encoding: 'utf8', timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
    console.log(result.stdout); if (result.stderr) console.error(result.stderr);
    const report = JSON.parse(readFileSync(path.join(output, `${name}.json`), 'utf8'));
    rmSync(run, { recursive: true });
    if (result.error || result.status !== 0 || report.error) throw Error(report.error || result.error?.message || `Scene exited ${result.status}`);
  }
  console.log(`WORKSPACE_DOCS_SAMPLES_OK ${cases.length} fresh-storage scenes; actual settings/docs components; ${cases.includes('http') ? 'real backend/client HTTP included' : 'synthetic API'}`);
} finally {
  if (backend && backend.exitCode === null) { const ended = once(backend, 'exit'); backend.kill('SIGTERM'); await ended; }
  if (log !== undefined) closeSync(log);
  rmSync(scene, { recursive: true, force: true });
}
