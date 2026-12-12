import { build } from 'esbuild';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';
import sampleScenes from './mobile-call-sample-scenes.cjs';
import { viteFileUrl } from './vite-file-url.mjs';

const renderer = fileURLToPath(new URL('..', import.meta.url));
const DRIVER = fileURLToPath(new URL('./mobile-call-samples-driver.cjs', import.meta.url));
const out = path.resolve(process.argv[2]);
const only = process.argv.slice(3);
const { sceneNames } = sampleScenes;
mkdirSync(out, { recursive: true });
const bundle = mkdtempSync(path.join(tmpdir(), 'mobile-call-bundle-'));
const css = readFileSync(path.join(renderer, 'mobile/main.jsx'), 'utf8').split('\n').filter(line => /import .*\.css/.test(line)).join('\n').replaceAll("'../src/", "'./src/").replaceAll("'./", "'./mobile/").replaceAll("'./mobile/src/", "'./src/");
const entry = `import React from 'react'; import { createRoot } from 'react-dom/client'; import MobileApp from './mobile/MobileApp.jsx';
${css}
import { mobileSourceFixture } from './test/mobile-source-fixture.mjs';
const session={phase:'connected',revision:1}; const source={...mobileSourceFixture(), subscribe:()=>()=>{}, session:()=>session, retry(){}};
createRoot(document.getElementById('root')).render(<MobileApp source={source}/>);`;

const said = (n, role, text) => ({ id: 'm' + n, rowId: n, role, windowId: 'sample', sender: role === 'user' ? 'Home' : 'sample', displayName: '样鼠', text, date: new Date(Date.now() - (40 - n) * 60000).toISOString(), attachments: [] });
const crew = `const query=new URLSearchParams(location.search); const name=query.get('name')||'样鼠';
const messages=${JSON.stringify([
  said(1, 'user', '样鼠，语音那张单交了吗'),
  said(2, 'assistant', '交了，昨晚一点多交的审，还在等审。'),
  said(3, 'user', '那你帮我看一眼它测试是不是全绿的'),
  said(4, 'assistant', '看了。Mac 那边全过；你那台 Windows 挑了四份，三十六个过、两个跳过，没有红的。'),
])};
const crew={agents:{sample:{displayName:name,state:'idle',activity:null,turn:null,canCall:true,runner:'pi',transport:'local',launchReady:true}},agentsReady:true,
  approvalStream:'sample',rooms:{sample:{messages,approvals:{},paging:{},disconnected:query.has('reconnecting')}},workspaces:[{id:'ws',displayName:'样鼠',mouseName:name,windows:['sample']}],avatars:{},orders:[],orderRows:{},orderSequences:{},refreshOrders(){},providers:[],
  sideWindows:[],sideWindowWorkspaces:[],refreshSideWindows(){},sideWindowQueued:[],meetingRequests:[],meetingUpdates:{connection:0,ids:{}},transport:'ready',projectsReady:true,profile:{name:'Home'},notice:'',setNotice(){},
  readOlder(){},noteKeep(){},loadAttachment:async()=>new Blob()};
export default () => crew;`;
const client = `const api=async(route,options={})=>{
  (window.__calls||=[]).push([options.method||'GET',route]);
  if(route.includes('/rounds?from='))return {rounds:[]};
  if(route.includes('/rounds?messageId='))return {round:{after:0}};
  if(route.endsWith('/rounds/retract'))return {ok:true};
  return {};
};
export const createDeviceClient=()=>({api,deviceId:'home',dispose(){},key:(...s)=>s.join(':'),revision:()=>0,subscribe:()=>()=>{},
  device:()=>({id:'home',kind:'local',capabilities:[]}),connection:async()=>({baseUrl:location.origin,token:'phone-key',phone:true}),
  fetch:async()=>new Response(null,{status:404}),readWindowAvatar:async()=>null});`;
const callSource = `export function createCallSource(){
  const listeners=new Set(); const push=event=>{for(const listener of listeners)listener(event);};
  window.__fakeCall={push,listening:()=>listeners.size,intents:[]};
  return Object.freeze({subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    send(intent){window.__fakeCall.intents.push(intent);if(intent.type==='mute')queueMicrotask(()=>push({type:'muted',muted:intent.muted}));},
    start(){},stepAway(){},comeBack(){},close(){}});
}`;
const fixtures = { crew, client, home: 'export default()=>({enabled:false})', callSource };

let failed = 0;
try {
  await build({ stdin: { contents: entry, loader: 'jsx', resolveDir: renderer }, bundle: true, format: 'esm', outdir: bundle, entryNames: 'app', loader: { '.ttf': 'file', '.otf': 'file', '.webp': 'file', '.md': 'text' }, plugins: [viteFileUrl, { name: 'fixtures', setup(builder) {
    builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/callSource\.js$/ }, () => ({ path: 'callSource', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: which }) => ({ contents: fixtures[which], loader: 'js', resolveDir: renderer }));
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
  } }] });
  writeFileSync(path.join(bundle, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script>window.__initialStorage={local:localStorage.length,session:sessionStorage.length};</script><script type="module" src="./app.js"></script>');
  cpSync(path.join(renderer, 'public/assets'), path.join(bundle, 'assets'), { recursive: true });
  for (const scene of only.length ? only : sceneNames) {
    const dir = mkdtempSync(path.join(tmpdir(), 'mobile-call-sample-'));
    try {
      const run = spawnSync(testElectron(), [DRIVER, bundle, dir, out, scene], { encoding: 'utf8', timeout: 45000 });
      let result;
      try { result = JSON.parse(readFileSync(path.join(out, `${scene}.json`), 'utf8')); } catch { throw Error(run.stderr || run.stdout); }
      if (result.error) { failed++; console.log(`FAIL ${scene}: ${result.error.split('\n')[0]}`); }
      else console.log(`PASS ${scene}: ${result.checks.length} checks, 390x844, fresh storage`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (existsSync(dir)) throw Error(`native data directory left behind: ${dir}`);
    }
  }
  console.log(`mobile call samples: ${(only.length ? only : sceneNames).length} scenes, ${failed} failed, native data directories removed`);
} finally { rmSync(bundle, { recursive: true, force: true }); }
if (failed) process.exitCode = 1;
