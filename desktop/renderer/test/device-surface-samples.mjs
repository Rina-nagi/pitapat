import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
export async function renderDeviceSurfaces(repo, output, label, screenshots) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'device-surfaces-'));
  mkdirSync(output, { recursive: true });
  const liveResources = process.env.DEVICE_RESOURCES_SAMPLE_FILE ? JSON.parse(readFileSync(process.env.DEVICE_RESOURCES_SAMPLE_FILE, 'utf8')) : null;
  const state = `import{deviceSurfaceData,deviceSurfaceClient,sampleTime,deviceNames}from ${JSON.stringify(path.join(here,'device-surface-data.mjs'))};
const kind=new URLSearchParams(location.search).get('case');Date.now=()=>Date.parse(sampleTime);
const data=deviceSurfaceData(kind);window.deviceSurfaceFixture={kind,names:deviceNames,initialStorage:localStorage.length};
export default function useCrew(client,selected){return{...data,approvalStream:selected}}
export const bridge={onOpenVoiceSettings:()=>()=>{},restartBackend:async()=>({ok:true}),getPhoneServeStatus:async()=>({state:kind==='phone-enable'?'off':'ready',url:'https://synthetic.example.test/m/'}),navigateBrowser:async()=>{},getBrowserState:async()=>({url:'about:blank',title:''}),onBrowserState:()=>()=>{},showBrowser:async()=>{},hideBrowser:async()=>{},setBrowserBounds:async()=>{},goBackBrowser:async()=>{},reloadBrowser:async()=>{},stopBrowser:async()=>{},backendTail:async()=>({log:{lines:[JSON.stringify({ts:sampleTime,level:'error',text:'合成后台停机日志'})]},service:{state:'not_installed'}})};
export const devices=[{id:'local',kind:'local',name:'样张电脑',state:'ready',enabled:true,capabilities:['login']},{id:'remote',kind:'ssh',name:'样张远端设备',state:kind==='backend-down'?'backend_down':'offline',reason:'needs_key',enabled:true,capabilities:[]}];
export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge,retry:async()=>{}};
export const createDeviceClient=(_source,id='local')=>{const client=deviceSurfaceClient(kind,id,id==='home'?{id:'home',kind:'web',name:'样张家',state:'ready',enabled:true,capabilities:[]}:devices.find(d=>d.id===id),bridge);const api=client.api;client.api=(route,options)=>kind==='resources-live'&&route==='/api/device/resources'?Promise.resolve(${JSON.stringify(liveResources)}):api(route,options);return client;};`;
  for (const platform of ['desktop','mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    await build({ entryPoints: { app: path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx') }, bundle: true, format: 'esm', outdir: dir, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'device-surface-boundaries', setup(builder) {
      builder.onResolve({filter:/^\/assets\//}, args=>({path:'.'+args.path,external:true}));
      builder.onResolve({filter:/\/useCrew\.js$|^device-surface-fixture$/},()=>({path:'state',namespace:'fixture'}));
      builder.onResolve({filter:/\/(?:deviceSource|deviceClient)\.js$/},()=>({path:'devices',namespace:'fixture'}));
      builder.onResolve({filter:/\/useHomeGroup\.js$/},()=>({path:'home',namespace:'fixture'}));
      builder.onResolve({filter:/\/webDeviceSource\.js$/},()=>({path:'web',namespace:'fixture'}));
      builder.onLoad({filter:/.*/,namespace:'fixture'},({path:id})=>({contents:{state,devices:'export{bridge,devices,deviceSource,createDeviceClient}from"device-surface-fixture";',home:'export default()=>({enabled:false});',web:'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;'}[id],loader:'js',resolveDir:path.join(renderer,'src')}));
    }}] });
    cpSync(path.join(renderer,'public/assets'),path.join(dir,'assets'),{recursive:true});
    writeFileSync(path.join(dir,'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
  }
  const home = path.join(scene,'outer-home'); mkdirSync(home);
  const driver = path.join(scene,'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here,'device-surface-driver.cjs'))})(${JSON.stringify({scene,output,label,screenshots,liveResources})})`);
  const env = testElectronEnv({ home, claudeConfig: home });
  const result=spawnSync(testElectron(), [driver], { env, encoding:'utf8',timeout:240000,maxBuffer:4*1024*1024});
  console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if(result.stderr)console.error(result.stderr);
  if(result.error)throw result.error;
  const report=JSON.parse(readFileSync(path.join(output,`${label}-computed.json`),'utf8'));
  for(const storage of report.storage){
    if(path.dirname(storage.path)!==path.join(scene,'user-data/Partitions')||!path.basename(storage.path).startsWith('storage-'))throw Error('Unexpected storage removal path');
    rmSync(storage.path,{recursive:true,force:true});storage.removed=!existsSync(storage.path);
  }
  writeFileSync(path.join(output,`${label}-computed.json`),JSON.stringify(report,null,2));
  if(result.status!==0||report.error)throw Error(report.error||`device surface runner exited ${result.status}`);
  return {...report,scene};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const report=await renderDeviceSurfaces(...process.argv.slice(2,5),true);
  console.log(JSON.stringify({scene:report.scene,samples:report.samples.length,storageScenes:report.storage.length,errors:report.console.filter(n=>n.level==='error')}));
}
