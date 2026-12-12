import { createRequire } from 'node:module';
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolTitleSampleData } from './tool-title-sample-data.mjs';
import { sidebarDevicesModule } from './sidebar-sample-data.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

function replaced(source, from, to) {
  if (!source.includes(from)) throw Error('sample device module changed: ' + from);
  return source.replace(from, to);
}

const CALL_BRIDGE = 'startCall:input=>window.mousecrew.startCall(input),getCall:()=>window.mousecrew.getCall(),showCall:()=>window.mousecrew.showCall(),onCallState:listener=>window.mousecrew.onCallState(listener),';
const devices = replaced(
  replaced(sidebarDevicesModule, 'export const bridge={', 'export const bridge={' + CALL_BRIDGE),
  ",{id:'remote',kind:'ssh',name:'离线样张设备',state:'offline',reason:'dropped',enabled:true,capabilities:[]}]", ']');

const crew = `localStorage.clear();const data=(${toolTitleSampleData.toString()})();
const at='2026-12-10T01:20:00.000Z';
Object.assign(data.agents.sample,{displayName:'小鼠',state:'idle',canCall:true});
data.avatars.sample='./assets/sample-avatar.png';data.profile.name='小林';
Object.assign(data.rooms.sample,{state:'idle',activity:null,messages:[
{id:'q',role:'user',name:'小林',date:at,text:'看一下语音那张单交了没'},
{id:'a',role:'assistant',name:'小鼠',date:at,phase:'done',text:'交了，昨晚一点多交的审，还在等审。'},
{id:'c',role:'user',name:'小林',date:at,text:'好，那我打给你说吧'}]});
for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','saveSettings','loadSessions'])data[name]=async()=>{};
data.listCommands=async()=>[];
export default()=>data;`;

export async function buildCallAppPage(dir, avatar) {
  const out = path.join(dir, 'app');
  mkdirSync(out);
  await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, splitting: true, format: 'esm', outdir: out, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'call-app-sample', setup(builder) {
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
    builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, devices, home: 'export default()=>({enabled:false});' }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
  } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(out, 'assets'), { recursive: true });
  copyFileSync(avatar || path.join(renderer, 'public/assets/dashboard-mascot.png'), path.join(out, 'assets/sample-avatar.png'));
  writeFileSync(path.join(out, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
}
