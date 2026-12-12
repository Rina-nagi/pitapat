import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, cpSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.resolve(here, '../../..');
const output = process.argv[2]; if (!path.isAbsolute(output || '')) throw Error('absolute output required'); mkdirSync(output, { recursive: true });
const scene = mkdtempSync(path.join(tmpdir(), 'mou377-live-'));
for (const name of ['home', 'data', 'bin', 'workspace', 'web', 'claude']) mkdirSync(path.join(scene, name));
const home = path.join(scene, 'home'), data = path.join(scene, 'data'), bin = path.join(scene, 'bin');
const token = 'mou377-isolated-fixture-not-a-real-token';
writeFileSync(path.join(data, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 0, tokenFile: path.join(data, 'auth.json') }));
writeFileSync(path.join(data, 'auth.json'), JSON.stringify({ token }), { mode: 0o600 });
writeFileSync(path.join(bin, 'claude'), `#!/opt/homebrew/bin/node
if (process.argv.includes('status')) { console.log(JSON.stringify({loggedIn:true,email:'fixture@example.test'})); process.exit(0); }
if (process.argv.includes('--version')) { console.log('2.1.0 fixture'); process.exit(0); }
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{let row;try{row=JSON.parse(line)}catch{return}
if(row.type==='control_request'){console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:row.request_id,response:{}}}));if(row.request?.subtype==='initialize')console.log(JSON.stringify({type:'system',subtype:'init',session_id:'fixture-session',tools:[],model:'fixture-model'}));}
if(row.type==='user')console.log(JSON.stringify({type:'result',subtype:'success',session_id:'fixture-session',result:'fixture',is_error:false}));});
`, { mode: 0o755 });
writeFileSync(path.join(bin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const isolated = { HOME: home, CLAUDE_CONFIG_DIR: path.join(scene, 'claude'), PATH: `${bin}:/opt/homebrew/bin:/usr/bin:/bin`, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8' };
let backendOut = '', backendErr = '', rendererOut = '', rendererErr = '', proxy, electron;
const backend = spawn(process.execPath, [path.join(repo, 'bin/mousecrew-server.js'), 'run', '--data-dir', data], { cwd: repo, env: isolated, stdio: ['ignore', 'pipe', 'pipe'] });
backend.stdout.on('data', data => { backendOut += data; }); backend.stderr.on('data', data => { backendErr += data; });
const backendClosed = new Promise(resolve => backend.on('close', resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { scene, steps: [], requests: [] };
try {
  let runtime;
  for (let i = 0; i < 400; i++) { if (existsSync(path.join(data, 'server.json'))) { runtime = JSON.parse(readFileSync(path.join(data, 'server.json'), 'utf8')); break; } if (backend.exitCode !== null) throw Error('backend exited: ' + backendErr); await delay(25); }
  assert.ok(runtime, 'backend ready'); const base = `http://127.0.0.1:${runtime.port}`;
  const api = async (route, body) => {
    const response = await fetch(base + route, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}) });
    const value = await response.json(); if (!response.ok) throw Error(route + ' ' + response.status + ' ' + JSON.stringify(value)); return value;
  };
  const { workspace } = await api('/api/workspaces', { displayName: '现场样鼠', workDir: path.join(scene, 'workspace') });
  const project = await api('/api/projects', { name: '现场项目', prefix: 'FIX' });
  await api('/api/threads', { name: '现场历史主线', owner: workspace.id, kind: 'main', project: project.id });
  await api('/api/threads', { name: '现场历史分支', owner: workspace.id, kind: 'branch', parent: '现场历史主线', project: project.id });
  report.setup = { workspace: workspace.id, project: project.id, recentProjectSource: 'real historical branch without window' };
  const source = `const device={id:'local',kind:'local',name:'隔离现场',state:'ready',enabled:true,capabilities:['login']};const bridge={onOpenVoiceSettings:()=>()=>{},getProfile:async()=>({name:'隔离用户',avatar:''})};export const deviceSource={devices:()=>[device],subscribe:()=>()=>{},localBridge:()=>bridge,connection:async()=>({baseUrl:location.origin,token:${JSON.stringify(token)}})};`;
  await build({ entryPoints: [path.join(repo, 'desktop/renderer/src/main.jsx')], bundle: true, format: 'esm', outdir: path.join(scene, 'web'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'isolated-device-connection', setup(builder) {
    builder.onResolve({ filter: /\/deviceSource\.js$/ }, () => ({ path: 'source', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: source, loader: 'js' }));
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
  } }] });
  cpSync(path.join(repo, 'desktop/renderer/public/assets'), path.join(scene, 'web/assets'), { recursive: true });
  writeFileSync(path.join(scene, 'web/index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'self\';font-src \'self\'"><link rel="stylesheet" href="/main.css"><div id="root"></div><script type="module" src="/main.js"></script></html>');
  proxy = http.createServer((req, res) => {
    if (req.url.startsWith('/api/') || req.url === '/healthz') {
      const request = { method: req.method, route: req.url }; report.requests.push(request);
      if (req.url === '/api/login' && req.method === 'POST') {
        let body = ''; req.on('data', chunk => { body += chunk; });
        req.on('end', () => { const parsed = JSON.parse(body), { workspaceId, windowId, side } = parsed; request.target = { workspaceId, windowId, side }; request.opening = Object.fromEntries(['topic', 'project'].filter(key => Object.hasOwn(parsed, key)).map(key => [key, parsed[key]])); });
      }
      const upstream = http.request(base + req.url, { method: req.method, headers: { ...req.headers, host: `127.0.0.1:${runtime.port}`, authorization: `Bearer ${token}` } }, incoming => { res.writeHead(incoming.statusCode, incoming.headers); incoming.pipe(res); });
      req.pipe(upstream); res.on('close', () => upstream.destroy()); upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); }); return;
    }
    const url = new URL(req.url, 'http://localhost'), file = path.resolve(scene, 'web', '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(path.join(scene, 'web') + '/') || !existsSync(file)) { res.writeHead(404); res.end(); return; }
    const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.ttf': 'font/ttf', '.otf': 'font/otf' };
    res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream'); res.end(readFileSync(file));
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'login-opening-live-driver.cjs'))})(${JSON.stringify({ scene, output, url, workspace: workspace.id, project: project.id })})`);
  const args = ['-i', ...Object.entries(isolated).map(([key, value]) => `${key}=${value}`), testElectron(), driver];
  console.log('/usr/bin/env ' + args.join(' '));
  electron = spawn('/usr/bin/env', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  electron.stdout.on('data', value => { rendererOut += value; }); electron.stderr.on('data', value => { rendererErr += value; });
  const status = await new Promise(resolve => electron.on('close', resolve));
  console.log(rendererOut); if (rendererErr) console.error(rendererErr);
  report.renderer = JSON.parse(readFileSync(path.join(output, 'live-ui.json'), 'utf8'));
  assert.equal(status, 0, report.renderer.error);
  const logins = report.requests.filter(row => row.route === '/api/login' && row.method === 'POST');
  assert.equal(logins.length, 4, 'main + no-project side + new-project side + settings replacement; existing side does not login');
  assert.deepEqual(logins[1].opening, { topic: '现场新主题' });
  assert.deepEqual(logins[2].opening, { topic: '现场新项目主题', project: report.renderer.createdProject });
  assert.deepEqual(logins[3].target, { workspaceId: workspace.id, windowId: report.renderer.replacedWindow, side: undefined });
  report.threads = await api('/api/threads');
  assert.equal(report.threads.find(row => row.name === '现场新主题')?.project, '');
  assert.equal(report.threads.find(row => row.name === '现场新项目主题')?.project, report.renderer.createdProject);
  report.options = await api('/api/window-open-options');
  report.roster = JSON.parse(readFileSync(path.join(data, 'agents.json'), 'utf8')).agents.map(({ id, side, displayName }) => ({ id, side, name: displayName }));
  console.log(JSON.stringify({ options: report.options, roster: report.roster }));
} catch (error) { report.error = error.stack; console.error(error); process.exitCode = 1; }
finally {
  proxy?.closeAllConnections(); proxy?.close();
  if (backend.exitCode === null) { const command = execFileSync('/bin/ps', ['-o', 'pid=,command=', '-p', String(backend.pid)], { encoding: 'utf8' }); assert.ok(command.includes(path.join(repo, 'bin/mousecrew-server.js')) && command.includes(data)); console.log('stopping ' + command.trim()); backend.kill('SIGTERM'); await backendClosed; }
  writeFileSync(path.join(output, 'live-report.json'), JSON.stringify(report, null, 2)); writeFileSync(path.join(output, 'backend.log'), backendOut + '\n' + backendErr);
  console.log('live_scene=' + scene);
}
