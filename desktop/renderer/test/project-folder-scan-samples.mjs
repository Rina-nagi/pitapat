import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
const [repo, output] = process.argv.slice(2);
const scene = mkdtempSync(path.join(tmpdir(), 'folder-scan-samples-'));
mkdirSync(output, { recursive: true });
try {
  const src = path.join(repo, 'desktop/renderer/src');
  await build({ stdin: { resolveDir: src, loader: 'jsx', contents: `
    import React, {useState} from 'react';import{createRoot}from'react-dom/client';
    import ProjectDropZone from './board/ProjectDropZone.jsx';import ProjectCreateDialog from './board/ProjectCreateDialog.jsx';
    import './theme.css';import './board/project-management.css';
    const config=await fetch('/fixture').then(r=>r.json());
    const api=async(route,options)=>{const r=await fetch(route,options),data=await r.json();if(!r.ok)throw Error(data.error);return data;};
    const bridge={pickProjectDirectory:async()=>({ok:true,value:config.root}),getProjectDropPath:async()=>({ok:true,value:config.root})};
    function Sample(){const[initial,setInitial]=useState(null),[notice,setNotice]=useState('');return <main style={{height:'100vh',padding:24,boxSizing:'border-box',background:'var(--canvas)',color:'var(--ink)',fontFamily:'var(--ui)'}}>
      <ProjectDropZone api={api} bridge={bridge} active isLocal writable showControls onAdd={setInitial} onNotice={setNotice}>
        <section style={{flex:1}}><h1>项目与线程</h1><p>文件夹查找仓库 · 隔离样张</p><p>使用临时目录里的真实 Git 仓库；不读取日用项目。</p><p role="status">{notice}</p></section>
      </ProjectDropZone>
      {initial&&<ProjectCreateDialog api={api} initial={initial} projects={[]} onClose={()=>setInitial(null)} onCreated={()=>{}}/>}
    </main>};createRoot(document.getElementById('root')).render(<Sample/>);` }, bundle: true, external: ['/assets/*'], format: 'esm', outfile: path.join(scene, 'app.js'), logLevel: 'silent' });
  writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';font-src \'self\';img-src \'self\' data:"><link rel="icon" href="data:,"><link rel="stylesheet" href="/app.css"><body style="margin:0"><div id="root"></div><script type="module" src="/app.js"></script></body></html>');
  for (const sample of ['list', 'attached', 'truncated', 'root']) {
    const storage = mkdtempSync(path.join(scene, 'storage-'));
    try {
      const driver = path.join(storage, 'driver.cjs');
      writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'project-folder-scan-driver.cjs'))})(${JSON.stringify({ repo, scene, storage, output, sample })});`);
      const args = ['-i', `HOME=${storage}`, `CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR}`, `PATH=${process.env.PATH}`, `TMPDIR=${storage}`, 'LANG=en_US.UTF-8', testElectron(), driver];
      console.log('/usr/bin/env ' + args.join(' '));
      const run = spawnSync('/usr/bin/env', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
      console.log(run.stdout); if (run.stderr) console.error(run.stderr);
      const report = JSON.parse(readFileSync(path.join(output, `${sample}.json`), 'utf8'));
      if (run.error || run.status !== 0 || report.error) throw Error(report.error || run.error || `Electron exited ${run.status}`);
      console.log(`PASS ${sample}: real scan → ${sample === 'root' || sample === 'list' ? 'create dialog' : 'result dialog'}`);
    } finally { rmSync(storage, { recursive: true, force: true }); }
  }
} finally { rmSync(scene, { recursive: true, force: true }); }
