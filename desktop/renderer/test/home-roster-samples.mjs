import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { viteFileUrl } from './vite-file-url.mjs';
const here = path.dirname(fileURLToPath(import.meta.url)), require = createRequire(import.meta.url);
const { build } = require('esbuild');

export async function renderHomeRosterSamples(repo, output, label) {
  assert.ok(path.isAbsolute(repo) && path.isAbsolute(output)); assert.ok(['before', 'after'].includes(label));
  const scene = mkdtempSync(path.join(tmpdir(), 'mou553-roster-')), renderer = path.join(repo, 'desktop/renderer');
  mkdirSync(output, { recursive: true });
  const report = { label, repo, scenes: [], calls: [] };
  try {
    for (const platform of ['desktop', 'mobile']) {
      const dir = path.join(scene, platform); mkdirSync(dir);
      const crew = `import{groupSampleData}from ${JSON.stringify(path.join(here, 'group-sample-data.mjs'))};const data=groupSampleData();for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','abort','loadSessions','refreshCrew','answerApproval','answerMeeting','readOlder','readOlderGroup','noteKeep','noteKeepGroup'])data[name]=()=>{};data.listCommands=async()=>[];data.send=()=>{throw Error('Samples must not send messages')};export default()=>data;`;
      const source = `const devices=[{id:${JSON.stringify(platform === 'mobile' ? 'home' : 'local')},kind:${JSON.stringify(platform === 'mobile' ? 'web' : 'local')},name:'家群名册样张',baseUrl:location.origin,state:'ready',enabled:true,capabilities:[]}];const session={phase:'connected',revision:1};export const deviceSource={${platform === 'mobile' ? "kind:'web',origin:location.origin," : ''}devices:()=>devices,offers:()=>[],subscribe:()=>()=>{},connection:async()=>({baseUrl:location.origin,token:'fixture-roster-samples'}),localBridge:()=>({onOpenVoiceSettings:()=>()=>{}}),session:()=>session,start(){},retry(){}};export const createWebDeviceSource=()=>deviceSource;`;
      await build({ entryPoints: [path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx')], bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'home-roster-boundaries', setup(builder) {
        builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
        builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/(?:deviceSource|webDeviceSource)\.js$/ }, () => ({ path: 'source', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, source }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
      } }] });
      cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
      writeFileSync(path.join(dir, 'bootstrap.js'), "window.rosterInitialStorage={local:localStorage.length,session:sessionStorage.length};if(localStorage.length||sessionStorage.length)throw Error('Storage was not empty before product import');await import('./app.js');\n");
      writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'self\';font-src \'self\'"><link rel="icon" href="data:,"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./bootstrap.js"></script></html>');
      const runDir = path.join(scene, platform + '-run'); mkdirSync(runDir);
      const server = await startServer(repo, runDir, scene);
      try {
        const driver = path.join(runDir, 'driver.cjs');
        writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'home-roster-sample-driver.cjs'))})(${JSON.stringify({ runDir, output, label, platform, base: server.base })})`);
        const args = ['-i', `HOME=${runDir}`, `CLAUDE_CONFIG_DIR=${runDir}`, 'PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', `TMPDIR=${tmpdir()}`, 'LANG=en_US.UTF-8', testElectron(), driver];
        console.log('/usr/bin/env ' + args.join(' '));
        const status = await new Promise((resolve, reject) => {
          const child = spawn('/usr/bin/env', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
          child.stdout.on('data', chunk => process.stdout.write(chunk)); child.stderr.on('data', chunk => process.stderr.write(chunk));
          child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }));
        });
        const result = JSON.parse(readFileSync(path.join(output, `${label}-${platform}.json`), 'utf8'));
        report.scenes.push(result); report.calls.push({ platform, calls: server.calls });
        assert.equal(status.code, 0, result.error || `Electron ended: ${status.signal}`);
        assert.deepEqual(result.errors, []); assert.ok(server.calls.every(call => call.authenticated));
        for (const target of [result.paths.home, result.paths.userData]) { assert.equal(path.dirname(target), runDir); rmSync(target, { recursive: true }); }
        result.storageRemoved = true;
      } finally { await server.close(); }
    }
    return report;
  } catch (error) { report.error = error.stack; throw error; }
  finally { writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); rmSync(scene, { recursive: true, force: true }); }
}

async function startServer(repo, directory, assets) {
  const fromRepo = createRequire(path.join(repo, 'package.json')), express = fromRepo('express');
  const HomeGroupView = fromRepo(path.join(repo, 'src/lib/HomeGroupView'));
  const homeRoster = fromRepo(path.join(repo, 'src/lib/homeRoster'));
  const GroupNames = fromRepo(path.join(repo, 'src/lib/GroupNames'));
  const { createHomeGroupRouter } = fromRepo(path.join(repo, 'src/routes/home-group'));
  const main = { id: 'ui-main', transport: 'local', displayName: '梅', homeIdentity: { id: 'sample-mouse', aliases: ['梅'] }, workspaceIdentity: { id: 'sample-mouse', name: '梅', aliases: ['梅'] } };
  let windows = [
    { ...main, id: 'ui-side', displayName: '梅 · 壳子 · 正在做的线', homeIdentity: { id: 'sample-mouse-s12345678', aliases: ['梅 · 壳子 · 正在做的线'] }, side: { parentThread: '正在做的线', collected: false } },
    { ...main, id: 'ui-collected', displayName: '梅 · 壳子 · 已收的线', homeIdentity: { id: 'sample-mouse-s87654321', aliases: ['梅 · 壳子 · 已收的线'] }, side: { parentThread: '已收的线', collected: true } },
    { ...main, state: 'offline' },
    { ...main, id: 'ui-melon', displayName: '新鼠', homeIdentity: { id: 'melon', aliases: ['新鼠'] }, workspaceIdentity: { id: 'melon', name: '新鼠', aliases: ['新鼠'] } },
  ];
  const group = new HomeGroupView({ config: { room: 'fixture', name: '样张家群', members: ['梅', '远端鼠', '后端', '审计', '书记员'] }, connected: () => true,
    getRoster: () => homeRoster(windows), post() { throw Error('Samples must not send home messages'); } });
  const names = new GroupNames(directory), app = express(), calls = [];
  app.use(express.json());
  app.use('/api', (req, res, next) => {
    const authenticated = req.get('Authorization') === 'Bearer fixture-roster-samples';
    calls.push({ route: req.originalUrl, method: req.method, authenticated });
    if (!authenticated) return res.sendStatus(401); next();
  });
  app.get('/api/user-notifications', (_req, res) => res.json({ notifications: [] }));
  app.get('/api/group-names', (_req, res) => res.json(names.snapshot()));
  app.get('/api/meetings', (_req, res) => res.json({ meetings: [] }));
  app.use(createHomeGroupRouter({ group, device: () => null, requireToken: (_req, _res, next) => next() }));
  app.use('/api', (req, res) => res.status(500).json({ error: `unexpected sample request: ${req.method} ${req.originalUrl}` }));
  app.post('/sample/collect', (_req, res) => { windows = windows.map(window => window.id === 'ui-side' ? { ...window, side: { ...window.side, collected: true } } : window); group.emit('roster', group.membership()); res.json({ ok: true }); });
  app.use('/desktop', express.static(path.join(assets, 'desktop'))); app.use('/mobile', express.static(path.join(assets, 'mobile')));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, calls, async close() { group.emit('close'); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderHomeRosterSamples(...process.argv.slice(2));
  console.log(JSON.stringify({ label: report.label, scenes: report.scenes.length, errors: report.scenes.flatMap(scene => scene.errors) }));
}
