import { testElectron } from './test-electron.mjs';
import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sidebarDevicesModule } from './sidebar-sample-data.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
export async function renderMessageSamples(repo, output, label) {
  if (!path.isAbsolute(repo) || !path.isAbsolute(output) || !['before', 'after'].includes(label)) throw Error('Expected absolute paths and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou366-samples-'));
  mkdirSync(output, { recursive: true });
  const crew = `import{sidebarSampleData}from ${JSON.stringify(path.join(here, 'sidebar-sample-data.mjs'))};import{initial}from ${JSON.stringify(path.join(here, 'message-interaction-data.mjs'))};localStorage.clear();const data=sidebarSampleData();data.rooms.sample.messages=initial;data.rooms.sample.approvals={};data.agents.sample.displayName='样张鼠';data.profile.name='样张用户';data.meetingRequests=[];for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','loadSessions','refreshCrew','answerApproval','answerMeeting','noteKeep','noteKeepGroup'])data[name]=async()=>{};data.listCommands=async()=>[];data.loadAttachment=async()=> (await fetch('./assets/dashboard-mascot.png')).blob();window.sampleClipboard=[];window.sampleFailure=false;Object.defineProperty(navigator,'clipboard',{configurable:true,value:{async writeText(text){sampleClipboard.push(text);if(sampleFailure)throw new DOMException('拒绝','NotAllowedError')}}});export default function useCrew(client,selected){return {...data,approvalStream:selected}}`;
  const home = `import{homeMessages}from ${JSON.stringify(path.join(here, 'message-interaction-data.mjs'))};export default()=>({enabled:true,connected:true,name:'样张家群',unread:0,members:['样张鼠'],messages:homeMessages,outbox:[],draft:'',setDraft(){},send(){},retry(){}});`;
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    await build({ entryPoints: [path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx')], entryNames: 'app', bundle: true, format: 'esm', outdir: dir, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'message-samples', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home, devices: sidebarDevicesModule, web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;' }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'self\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
  }
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'message-sample-driver.cjs'))})(${JSON.stringify({ scene, output, label })})`);
  const run = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  console.log(run.stdout); console.error(run.stderr);
  const report = JSON.parse(readFileSync(path.join(output, label + '-samples.json'), 'utf8'));
  if (run.status !== 0 || report.error) throw Error(JSON.stringify(report));
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await renderMessageSamples(...process.argv.slice(2))));
