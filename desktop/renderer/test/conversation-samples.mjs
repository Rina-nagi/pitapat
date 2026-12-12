import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { toolTitleSampleData } from './tool-title-sample-data.mjs';
import { sidebarDevicesModule } from './sidebar-sample-data.mjs';
import { ordinaryFlowSampleData } from './ordinary-flow-sample-data.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderConversationSamples(repo, output, label, screenshots = true) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after', 'hold', 'failure', 'flow-before', 'flow-after'].includes(label)) throw Error('Expected absolute repository/output and before|after|hold|failure|flow-before|flow-after');
  const flow = label.startsWith('flow-');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou491-samples-'));
  mkdirSync(output, { recursive: true });
  try {
    const crew = `import{useSyncExternalStore}from'react';if(location.hash.startsWith('#desktop-quota')&&(localStorage.length||sessionStorage.length))throw Error('Quota scene storage was not empty');if((location.hash.includes('-hold-')||location.hash.includes('-failure-'))&&(localStorage.length||sessionStorage.length))throw Error('Issue scene storage was not empty');localStorage.clear();window.conversationInitialStorage=localStorage.length;Date.now=()=>Date.parse('2026-10-26T16:01:26Z');const data=(${toolTitleSampleData.toString()})();if(location.hash==='#side'){data.agents.sample.displayName='很长的样张鼠名字 · 非常长的工作线名称';data.sideWindows=[{id:'sample',mouseName:'很长的样张鼠名字',displayName:data.agents.sample.displayName,workspace:data.workspaces[0].id,side:{parent:'parent',branch:'line',parentThread:'非常长的工作线名称用于检查省略'}}]}const room=data.rooms.sample;room.active=room.messages[1].id;room.context={tokens:12345,window:200000,sessionBytes:65536};room.compactions=3;data.quotas['openai-codex']={billing:'subscription',windows:[{minutes:300,usedPercent:17,resetsAt:'2026-10-26T17:00:00Z'}]};room.provider='openai-codex';room.messages[1].turn.items=room.messages[1].turn.items.filter(item=>item.id==='tool-9');const tool=room.messages[1].turn.items[0];tool.output='Checking sample dimensions…';${flow ? 'if(localStorage.length||sessionStorage.length)throw Error("Flow scene storage was not empty");' : ''}for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','loadSessions'])data[name]=async()=>{};data.listCommands=async()=>[];let version=0;const listeners=new Set();${flow ? `data.noteKeep=()=>{};const activate=(${ordinaryFlowSampleData.toString()})(room,tool);window.showLiveFlow=()=>{activate();version++;listeners.forEach(fn=>fn());};` : ''}if(location.hash.includes('-hold-')){const reason=location.hash.includes('-cybersecurity')?'cybersecurity':location.hash.includes('-quota')?'quota':null;data.agents.sample.humanReviewHold=reason?{reason,...(reason==='quota'?{releaseAt:'2026-11-11T20:51:00Z'}:{})}:null;if(reason){data.agents.sample.state=room.state='stopped';room.activity=null;room.messages[1].phase='done';tool.status='done'}if(reason==='quota'){data.quotas['openai-codex'].windows[0].usedPercent=100;data.quotas['openai-codex'].windows[0].resetsAt='2026-11-11T20:51:00Z'}}if(location.hash.includes('-failure-')){data.agents.sample.modelFailure={message:'400: 模型不存在 (InferHub.APIG.0101.404)',at:'2026-11-11T12:00:00Z'};data.agents.sample.state=room.state='idle';room.activity=null;room.messages[1].phase='done';tool.status='done';if(location.hash.endsWith('-held'))data.agents.sample.humanReviewHold={reason:'cybersecurity'}}if(location.hash.startsWith('#desktop-quota')){const claude=location.hash==='#desktop-quota-claude';const provider=claude?'claude':'codex';data.agents.sample={...data.agents.sample,displayName:claude?'Claude 样张鼠':'Codex 样张鼠',runner:claude?'claude':'pi',provider:claude?'claude':'openai-codex'};room.provider=provider;room.speed={tokensPerSecond:37.4,steps:20};const today=new Date(Date.now());today.setHours(5,44,0,0);const next=new Date(today);next.setDate(next.getDate()+7);data.quotas[provider]={provider,billing:'subscription',windows:[{minutes:300,usedPercent:17,resetsAt:today.toISOString()},{minutes:10080,usedPercent:28,resetsAt:next.toISOString()}],...(claude?{}:{resetCredits:{availableCount:2,cards:[{id:'sample-first',expiresAt:'2026-12-01T04:32:00',title:null},{id:'sample-second',expiresAt:'2026-12-02T06:59:00',title:null}],observedAt:new Date(Date.now()).toISOString()}})};window.quotaCalls=[];data.resetCreditTarget=card=>card;data.resetCreditPending=false;data.consumeResetCredit=async card=>{window.quotaCalls.push({creditId:card.id,idempotencyKey:crypto.randomUUID()});const quota={...data.quotas[provider],windows:data.quotas[provider].windows.map(item=>({...item,usedPercent:0})),resetCredits:{availableCount:data.quotas[provider].resetCredits.availableCount-1,cards:data.quotas[provider].resetCredits.cards.slice(1),observedAt:new Date(Date.now()).toISOString()}};data.quotas[provider]=quota;version++;listeners.forEach(fn=>fn());return{outcome:'reset',quota}}}window.conversationFixture={update(status){tool.output+='\\nAnother output line';if(status)tool.status=status;version++;listeners.forEach(fn=>fn())}};const subscribe=fn=>{listeners.add(fn);return()=>listeners.delete(fn)};export default function useCrew(client,selected){useSyncExternalStore(subscribe,()=>version);if((location.hash.includes('-hold-')||location.hash.includes('-failure-'))&&client.deviceId==='remote')return{...data,agents:{},rooms:{},workspaces:[],transport:'disconnected',approvalStream:selected};return{...data,approvalStream:selected}};`;
    for (const platform of ['desktop', 'mobile']) {
      const dir = path.join(scene, platform); mkdirSync(dir);
      await build({ entryPoints: [path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx')], bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'conversation-samples', setup(builder) {
        builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
        builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, devices: sidebarDevicesModule, home: 'export default()=>({enabled:false});', web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;' }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
      } }] });
      cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
      writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
    }
    let report = { label, samples: [], errors: [] };
    if (!flow && !['hold', 'failure'].includes(label)) {
      const outerHome = path.join(scene, 'outer-home'); mkdirSync(outerHome);
      const driver = path.join(scene, 'driver.cjs');
      writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'conversation-sample-driver.cjs'))})(${JSON.stringify({ scene, pageRoot: scene, output, label, screenshots })})`);
      const env = testElectronEnv({ home: outerHome });
      const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 });
      console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
      if (result.error) throw result.error;
      report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
      if (result.status !== 0 || report.error) throw Error(report.error || `conversation runner exited ${result.status}`);
    }
    const scenes = flow ? ['desktop-flow', 'mobile-flow'] : label === 'failure' ? ['desktop-failure-model', 'desktop-failure-held', 'mobile-failure-model', 'mobile-failure-held'] : label === 'hold' ? ['desktop-hold-quota', 'desktop-hold-cybersecurity', 'desktop-hold-none', 'mobile-hold-quota'] : ['desktop-quota', 'desktop-quota-claude', 'desktop-quota-confirm', 'desktop-quota-result'];
    for (const sceneName of scenes) {
      const runScene = mkdtempSync(path.join(scene, sceneName + '-'));
      try {
        const outerHome = path.join(runScene, 'outer-home'); mkdirSync(outerHome);
        const driver = path.join(runScene, 'driver.cjs');
        writeFileSync(driver, `require(${JSON.stringify(path.join(here, flow ? 'ordinary-flow-sample-driver.cjs' : 'conversation-sample-driver.cjs'))})(${JSON.stringify({ scene: runScene, pageRoot: scene, sceneName, output, label, screenshots })})`);
        const env = testElectronEnv({ home: outerHome });
        const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 });
        console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
        if (result.error) throw result.error;
        const single = JSON.parse(readFileSync(path.join(output, `${label}-${sceneName}-computed.json`), 'utf8'));
        if (result.status !== 0 || single.error) throw Error(single.error || `${sceneName} exited ${result.status}`);
        report.samples.push(...single.samples.map(sample => ({ ...sample, paths: single.paths })));
      } finally { rmSync(runScene, { recursive: true, force: true }); }
      if (existsSync(runScene)) throw Error('Quota scene directory was not removed');
    }
    writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
    return report;
  } finally { rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderConversationSamples(...process.argv.slice(2));
  console.log(JSON.stringify({ samples: report.samples.length, errors: report.errors }));
}
