import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderProjectSidebar(repo, output, screenshots = true) {
  const root = mkdtempSync(path.join(tmpdir(), 'project-sidebar-'));
  mkdirSync(output, { recursive: true });
  const renderer = path.join(repo, 'desktop/renderer');
  const fixture = JSON.stringify(path.join(here, 'project-sidebar-fixture.mjs'));
  const devices = `import{projectSidebarApi}from ${fixture};const fixture=projectSidebarApi();window.projectFixture=fixture;window.projectInitialStorage={local:localStorage.length,session:sessionStorage.length};export const devices=[{id:'local',name:'这台电脑',kind:'local',state:'ready',enabled:true,capabilities:[]}];export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>({onOpenVoiceSettings:()=>()=>{}})};export const createDeviceClient=()=>({deviceId:'local',device:()=>devices[0],revision:()=>0,key:(...parts)=>parts.join(':'),api:fixture.api,subscribe:()=>()=>{},readGroupNames:async()=>({}),dispose(){}});`;
  const crew = `import{projectSidebarCrew}from ${fixture};const crew=projectSidebarCrew();export default(client,selected)=>({...crew,approvalStream:selected,noteKeep(){},noteKeepGroup(){}});`;
  try {
    await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, format: 'esm', outfile: path.join(root, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'project-sidebar-boundaries', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, devices, home: 'export default()=>({enabled:false,members:[],messages:[]});' }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(root, 'assets'), { recursive: true });
    writeFileSync(path.join(root, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
    const report = { samples: [] };
    for (const width of [1100, 1440]) for (const kind of ['open', 'thread', 'collected', 'decision', 'rest', 'create', 'readonly', 'created']) {
      const runtime = mkdtempSync(path.join(root, 'runtime-'));
      const driver = path.join(runtime, 'driver.cjs'), name = `${width}-${kind}`;
      writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'project-sidebar-driver.cjs'))})(${JSON.stringify({ root, runtime, output, width, kind, screenshots })})`);
      const result = spawnSync(testElectron(), [driver], { env: testElectronEnv({ home: runtime, extra: { CFFIXED_USER_HOME: runtime } }), encoding: 'utf8', timeout: 40000, maxBuffer: 4 * 1024 * 1024 });
      writeFileSync(path.join(output, name + '.log'), result.stdout + '\n' + result.stderr);
      const record = JSON.parse(readFileSync(path.join(output, name + '.json'), 'utf8'));
      rmSync(runtime, { recursive: true, force: true }); record.storageRemoved = !existsSync(runtime);
      report.samples.push(record); console.log(name + ': ' + (record.error || 'passed'));
      if (result.error || result.status !== 0 || record.error) throw result.error || Error(record.error || `project sidebar exited ${result.status}`);
    }
    writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    return report;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderProjectSidebar(...process.argv.slice(2));
  console.log(`project sidebar: ${report.samples.length} scenes passed`);
}
