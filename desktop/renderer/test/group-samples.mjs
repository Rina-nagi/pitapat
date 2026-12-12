import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { startGroupSampleServer } from './group-sample-server.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderGroupSamples(repo, output, label, screenshots = true) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou494-groups-'));
  mkdirSync(output, { recursive: true });
  const report = { label, repo, samples: [], scenes: [], requests: [], errors: [] };
  try {
    const crew = `import{groupSampleData,crowdedGroupSampleData}from ${JSON.stringify(path.join(here, 'group-sample-data.mjs'))};Date.now=()=>Date.parse('2026-11-05T05:00:11Z');const data=location.search.includes('crowded')?crowdedGroupSampleData():groupSampleData();for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','abort','loadSessions','refreshCrew','answerApproval','answerMeeting','readOlder','readOlderGroup','noteKeep','noteKeepGroup'])data[name]=()=>{};data.listCommands=async()=>[];data.send=()=>{throw Error('Samples must not send messages')};export default function useCrew(client,selected){return{...data,approvalStream:selected}};`;
    const home = `import{groupSampleHome}from ${JSON.stringify(path.join(here, 'group-sample-data.mjs'))};export default()=>({...groupSampleHome,setDraft(){},send(){throw Error('Samples must not send home messages')},retry(){}});`;
    for (const platform of ['desktop', 'mobile']) {
      const dir = path.join(scene, platform); mkdirSync(dir);
      const source = `const devices=[{id:${JSON.stringify(platform === 'mobile' ? 'home' : 'local')},kind:${JSON.stringify(platform === 'mobile' ? 'web' : 'local')},name:'群聊样张设备',baseUrl:location.origin,state:'ready',enabled:true,capabilities:[]}];const session={phase:'connected',revision:1};export const deviceSource={${platform === 'mobile' ? "kind:'web',origin:location.origin," : ''}devices:()=>devices,offers:()=>[],subscribe:()=>()=>{},connection:async()=>({baseUrl:location.origin,token:'fixture-group-samples'}),localBridge:()=>({onOpenVoiceSettings:()=>()=>{}}),session:()=>session,start(){},retry(){},unauthorized(){throw Error('Fixture authentication failed')}};export const createWebDeviceSource=()=>deviceSource;`;
      await build({ entryPoints: [path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx')], bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'group-sample-boundaries', setup(builder) {
        builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
        builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/(?:deviceSource|webDeviceSource)\.js$/ }, () => ({ path: 'source', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home, source }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
      } }] });
      cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
      writeFileSync(path.join(dir, 'bootstrap.js'), "window.groupInitialStorage={local:localStorage.length,session:sessionStorage.length};if(localStorage.length||sessionStorage.length)throw Error('Sample storage was not empty before product import');await import('./app.js');\n");
      writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'self\';font-src \'self\'"><link rel="icon" href="data:,"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./bootstrap.js"></script></html>');
    }
    const cases = [['desktop', 'long-name'], ['desktop', 'long-name-narrow'], ['desktop', 'crowded-default'], ['desktop', 'crowded-short'], ['desktop', 'top'], ['desktop', 'mention'], ['desktop', 'interjection'], ['desktop', 'create'], ['desktop', 'rename-app'], ['desktop', 'rename-home'], ['desktop', 'rename-meeting'], ['mobile', 'top'], ['mobile', 'mention'], ['mobile', 'names']];
    for (const [platform, kind] of cases) {
      const caseDir = path.join(scene, `${platform}-${kind}`); mkdirSync(caseDir);
      const data = path.join(caseDir, 'backend'); mkdirSync(data);
      const server = await startGroupSampleServer(repo, data, scene);
      try {
        if (kind.startsWith('long-name')) await fetch(`${server.base}/sample/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'seed-long-names' }) });
        if (kind === 'names' || kind === 'crowded-short') await fetch(`${server.base}/sample/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'seed-names' }) });
        const phases = label === 'after' && kind.startsWith('rename-') ? ['first', 'reopen'] : ['first'];
        for (const phase of phases) {
          if (phase === 'reopen') await fetch(`${server.base}/sample/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reload-names' }) });
          const runDir = path.join(caseDir, phase); mkdirSync(runDir);
          const driver = path.join(runDir, 'driver.cjs'), config = { runDir, output, label, screenshots, platform, kind, phase, base: server.base };
          writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'group-sample-driver.cjs'))})(${JSON.stringify(config)})`);
          const env = testElectronEnv({ home: runDir, claudeConfig: runDir });
          console.log(testElectron() + ' ' + JSON.stringify(env));
          const status = await new Promise((resolve, reject) => {
            const child = spawn(testElectron(), [driver], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 });
            child.stdout.on('data', chunk => process.stdout.write(chunk)); child.stderr.on('data', chunk => process.stderr.write(chunk));
            child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }));
          });
          const result = JSON.parse(readFileSync(path.join(output, `${label}-${platform}-${kind}-${phase}.json`), 'utf8'));
          report.scenes.push(result); report.samples.push(...result.samples); report.errors.push(...result.errors);
          assert.equal(status.code, 0, result.error || `Electron ended: ${status.signal}`); assert.equal(result.error, undefined);
          for (const target of [result.paths.home, result.paths.userData]) { assert.equal(path.dirname(target), runDir); assert.ok(existsSync(target)); rmSync(target, { recursive: true }); assert.equal(existsSync(target), false); }
          result.storageRemoved = true;
        }
        report.requests.push({ platform, kind, calls: server.calls, names: server.names(), meetings: server.meetings() });
        assert.deepEqual(server.unexpected, []);
        assert.ok(server.calls.every(call => call.authenticated), 'all actual API requests used the device credential');
      } finally { await server.close(); }
    }
    return report;
  } catch (error) { report.error = error.stack; throw error; }
  finally { writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderGroupSamples(...process.argv.slice(2));
  console.log(JSON.stringify({ samples: report.samples.length, scenes: report.scenes.length, errors: report.errors }));
}
