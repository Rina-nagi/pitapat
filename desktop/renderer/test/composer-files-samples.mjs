import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { controlBridgeModule } from './control-sample-data.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
export const composerScenes = [
  ...[1440, 1280, 1100, 960].flatMap(width => [0, 1, 2, 10].map(count => ({ width, height: 900, sample: `chat-${count}`, count }))),
  ...[0, 2, 10].map(count => ({ width: 1100, height: 700, sample: `chat-${count}`, count })),
  { width: 1100, height: 900, sample: 'multiline', count: 2 },
  { width: 1100, height: 900, sample: 'browser', count: 2 },
  { width: 1100, height: 900, sample: 'group', count: 2 },
  ...[1280, 1100].flatMap(width => ['commands', 'mentions', 'terminal-drag', 'terminal-files'].map(sample => ({ width, height: 900, sample, count: 10 }))),
  ...[0, 1, 2, 10].map(count => ({ width: 390, height: 844, sample: `chat-${count}`, count, mobile: true })),
];

export async function composerFileSamples(repo, output, screenshots = false) {
  const scene = mkdtempSync(path.join(tmpdir(), 'composer-files-'));
  mkdirSync(output, { recursive: true });
  const renderer = path.join(repo, 'desktop/renderer');
  const crew = `import{approvalSampleData}from ${JSON.stringify(path.join(here, 'approval-sample-data.mjs'))};
    const data=approvalSampleData('attachments');data.attachmentLimits={count:10};
    data.rooms.sample.messages=Array.from({length:24},(_,i)=>({id:'message-'+i,role:i%2?'assistant':'user',name:i%2?'示例助手':'示例用户',date:'2026-11-01T12:00:00Z',text:i===23?'最新一条消息：这句话必须完整露出来。':'这是合成对话，第 '+(i+1)+' 条。\\n用于检查附件、滚动与输入区域之间的留白。',phase:'done'}));
    data.group=data.rooms.sample.messages;
    for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','loadSessions','refreshCrew','saveSettings','noteKeep','readOlder'])data[name]=()=>{};
    data.listCommands=async()=>({known:true,commands:[{name:'usage',description:'查看用量',kind:'local'},{name:'help',description:'查看帮助',kind:'local'}]});
    export default()=>data;`;
  const reports = [];
  try {
    for (const mobile of [false, true]) {
      const dir = path.join(scene, mobile ? 'mobile' : 'desktop'); mkdirSync(dir);
      await build({ entryPoints: [path.join(renderer, mobile ? 'mobile/main.jsx' : 'src/main.jsx')], bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'composer-files-fixture', setup(builder) {
        builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
        builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/device(Source|Client)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home: 'export default()=>({enabled:false});', devices: controlBridgeModule.replace('revision:()=>1,', 'revision:()=>1,readGroupNames:async()=>({app:null,home:null}),'), web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;' }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
      } }] });
      cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
      writeFileSync(path.join(dir, 'bootstrap.js'), 'window.composerInitialStorage={local:localStorage.length,session:sessionStorage.length};import("./app.js");');
      writeFileSync(path.join(dir, 'app.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./bootstrap.js"></script></html>');
      for (const item of composerScenes.filter(item => !!item.mobile === mobile)) {
        const { width, height, sample } = item;
        const storage = mkdtempSync(path.join(scene, 'storage-'));
        const driver = path.join(storage, 'driver.cjs');
        writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'composer-files-driver.cjs'))})(${JSON.stringify({ ...item, scene, storage, output, screenshots, mobile })});`);
        const home = path.join(storage, 'outer-home'); mkdirSync(home);
        const env = testElectronEnv({ home, claudeConfig: process.env.CLAUDE_CONFIG_DIR, searchPath: process.env.PATH, tmp: storage });
        console.log(testElectron() + ' ' + JSON.stringify(env));
        const run = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 25000, maxBuffer: 2 * 1024 * 1024 });
        console.log(run.stdout); if (run.stderr) console.error(run.stderr);
        const report = JSON.parse(readFileSync(path.join(output, `${width}x${height}-${sample}.json`), 'utf8'));
        reports.push(report);
        rmSync(storage, { recursive: true });
        console.log('STORAGE_REMOVED ' + storage);
        if (run.error || run.status !== 0 || report.error) throw Error(report.error || run.error || `Electron exited ${run.status}`);
      }
    }
    writeFileSync(path.join(output, 'measurements.json'), JSON.stringify(reports, null, 2));
    return reports;
  } finally { rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await composerFileSamples(process.argv[2], process.argv[3], true);
