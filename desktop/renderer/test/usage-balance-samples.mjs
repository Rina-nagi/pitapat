import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { testElectron } from './test-electron.mjs';
import { viteFileUrl } from './vite-file-url.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url)), renderer = path.dirname(here), output = path.resolve(process.argv[2]);
const selected = process.argv.slice(3), bundle = mkdtempSync(path.join(os.tmpdir(), 'usage-balance-bundle-')), electron = testElectron();
mkdirSync(output, { recursive: true });
const scenes = { desktop: ['api', 'many-before', 'many-after', 'found', 'subscription', 'unsupported', 'unavailable', 'not-configured', 'loading', 'stale', 'metrics', 'subscription-agents', 'subscription-models', 'remote', 'empty', 'legacy', 'offline'], mobile: ['api', 'subscription-agents', 'subscription-models', 'remote'] };
const results = [];
try {
  for (const platform of Object.keys(scenes)) {
    const entry = path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx');
    const css = [...readFileSync(entry, 'utf8').matchAll(/^import ['"]([^'"]+\.css)['"]/gm)].map(match => `import ${JSON.stringify(path.resolve(path.dirname(entry), match[1]))};`);
    const dir = path.join(bundle, platform); mkdirSync(dir);
    await build({ plugins: [viteFileUrl, { name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }], stdin: { contents: `import ${JSON.stringify(path.join(here, 'usage-balance-sample-fixture.jsx'))};\n${css.join('\n')}`, resolveDir: renderer, loader: 'jsx' }, bundle: true, outdir: dir, entryNames: 'app', define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file', '.otf': 'file', '.webp': 'file', '.png': 'file', '.svg': 'file' } });
    writeFileSync(path.join(dir, 'app.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';font-src \'self\';img-src \'self\' data:;connect-src \'none\'"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script></html>');
    for (const scene of scenes[platform]) {
      if (selected.length && !selected.includes(`${platform}-${scene}`)) continue;
      const home = mkdtempSync(path.join(os.tmpdir(), 'usage-balance-scene-'));
      try {
        const config = { home, bundle, output, scene, platform }, driver = path.join(home, 'main.cjs');
        writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'usage-balance-sample-driver.cjs'))})(${JSON.stringify(config)}).catch(error=>{console.error(error);require('electron').app.exit(1)});`);
        const result = spawnSync(electron, [driver], { encoding: 'utf8', timeout: 25000, env: { ...process.env, HOME: home } });
        process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
        assert.equal(result.status, 0, `${platform}-${scene}: ${result.error || result.signal || result.stderr}`);
        results.push({ platform, scene, removedHome: home }); console.log(`PASS ${platform}-${scene}`);
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
  }
} finally {
  rmSync(bundle, { recursive: true, force: true });
  writeFileSync(path.join(output, 'scenes.json'), JSON.stringify(results, null, 2));
}
