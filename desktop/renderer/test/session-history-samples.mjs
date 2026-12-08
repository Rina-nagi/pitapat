import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { controlBridgeModule } from './control-sample-data.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderSessionHistory(repo, output, screenshots = false) {
  const scene = mkdtempSync(path.join(tmpdir(), 'session-history-render-'));
  mkdirSync(output, { recursive: true });
  const renderer = path.join(repo, 'desktop/renderer');
  const crew = `import React from 'react';import{controlSampleData}from ${JSON.stringify(path.join(here, 'control-sample-data.mjs'))};
    window.initialHistoryStorage={local:localStorage.length,session:sessionStorage.length};
    const data=controlSampleData('plain');data.rooms.sample.approvals={};data.rooms.sample.messages=[];
    const rows=[
      {localSessionId:'written',sessionId:'cli-written',title:'原话库以数据库为准 / '+ '这一窗讨论过的长标题'.repeat(15),orders:[{id:'TASK-100',title:'让每段会话都有一个清楚而且可以搜索的名字'.repeat(9)}],handoff:'written'},
      {localSessionId:'multi',sessionId:'cli-multi',title:'会话记录弹窗',orders:[{id:'TASK-101',title:'不在多单行显示这个单名'},{id:'TASK-102',title:null},{id:'TASK-103',title:'另一张单'}],handoff:'written'},
      {localSessionId:'open',sessionId:'cli-open',title:'正在聊的这一段',orders:[],handoff:'open'},
      {localSessionId:'none',sessionId:'cli-none',title:'以前的会话',orders:[{id:'TASK-104',title:null}],handoff:'none'},
      {sessionId:'old-cli',title:'',orders:[],handoff:'none'},
      {localSessionId:'error',sessionId:'cli-error',title:'读不了的摘要',orders:[],handoff:'written'},
      {localSessionId:'other',sessionId:'cli-other',title:'另一种模型',orders:[],handoff:'none',runner:'claude'}
    ].map(row=>({runner:'pi',lastActiveAt:'2026-11-14T12:00:00Z',...row}));
    const state=window.historyFixture={rows,requests:[],switches:[],failList:false,holdSwitch:false};
    state.api=async(route,options)=>{
      state.requests.push({route,method:options?.method||'GET'});
      const url=new URL(route,'http://fixture.test');
      if(url.pathname.endsWith('/handoff')){
        const id=url.pathname.split('/').at(-2);
        if(id==='error')throw Error('unreadable');
        if(id==='multi')return await new Promise(resolve=>state.resolveView=resolve);
        if(id==='written')return {status:'written',text:'## 标题\\n原话库以数据库为准\\n\\n交接独有暗号\\n<img src=x onerror=alert(1)>'};
        return {status:id==='open'?'open':'none'};
      }
      if(state.failList){state.failList=false;throw Error('offline');}
      const q=url.searchParams.get('q')||'';
      const result={currentLocalSessionId:'open',sessions:rows.filter(row=>!q||[row.title,JSON.stringify(row.orders),row.localSessionId==='written'?'交接独有暗号':''].join(' ').includes(q))};
      if(q==='慢的搜索')return await new Promise(resolve=>state.resolveSearch=()=>resolve(result));
      return result;
    };
    data.changeSession=async(id,localSessionId)=>{state.switches.push({id,localSessionId});if(state.holdSwitch)return await new Promise(resolve=>state.resolveSwitch=resolve);return true;};
    for(const name of ['refreshOrders','send','abort','loadSessions','refreshCrew','answerApproval','answerMeeting'])data[name]=async()=>{};data.listCommands=async()=>[];
    export default function(){const[,update]=React.useState(0);state.patch=fn=>{fn(data);update(n=>n+1);};return data;}`;
  const devices = controlBridgeModule.replace('api:async route=>{', "api:async(route,options)=>{if(route.startsWith('/api/agents/sample/sessions'))return window.historyFixture.api(route,options);");
  let report;
  try {
    await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, format: 'esm', outfile: path.join(scene, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'session-history-boundaries', setup(b) {
      b.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      b.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      b.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      b.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, devices, home: 'export default()=>({enabled:false});' }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
    writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="app.css"><div id="root"></div><script type="module" src="app.js"></script></html>');
    const home = path.join(scene, 'home'); mkdirSync(home);
    writeFileSync(path.join(scene, 'driver.cjs'), `require(${JSON.stringify(path.join(here, 'session-history-driver.cjs'))})(${JSON.stringify({ scene, output, screenshots })})`);
    const result = spawnSync(testElectron(), [path.join(scene, 'driver.cjs')], { env: testElectronEnv({ home, searchPath: process.env.PATH, extra: { CFFIXED_USER_HOME: home } }), encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    console.log(result.stdout); if (result.stderr) console.error(result.stderr);
    if (result.error) throw result.error;
    report = JSON.parse(readFileSync(path.join(output, 'session-history.json'), 'utf8'));
    if (result.status !== 0 || report.error) throw Error(report.error || `session history runner exited ${result.status}`);
    for (const measured of report.scenes) {
      const storage = path.join(scene, 'user-data', 'Partitions', measured.kind);
      rmSync(storage, { recursive: true });
      measured.storageRemoved = !existsSync(storage);
    }
  } catch (error) {
    let left;
    try { left = readdirSync(scene, { recursive: true }).join('\n'); } catch (listing) { left = `cannot list: ${listing.code}`; }
    console.error(`session history scene kept: ${scene}\n${left}`);
    throw error;
  }
  rmSync(scene, { recursive: true, force: true });
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await renderSessionHistory(...process.argv.slice(2), true);
