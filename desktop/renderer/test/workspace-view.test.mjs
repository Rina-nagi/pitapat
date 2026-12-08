import test from 'node:test';
import { localSourceModule } from './device-fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { themeEnvironment } from './theme-environment.mjs';

const require = createRequire(import.meta.url);
const clientReact = { ...React, useSyncExternalStore: (subscribe, snapshot, serverSnapshot = snapshot) => React.useSyncExternalStore(subscribe, snapshot, serverSnapshot) };
const { build } = require('esbuild');

test('one workspace heading renders each of its windows with fetched avatar URLs', async () => {
  const mock = {
    agents: {
      one: { id: 'one', displayName: 'Alpha', runner: 'pi', model: 'pi-model', state: 'idle' },
      two: { id: 'two', displayName: 'Beta', runner: 'claude', state: 'stopped' },
    },
    workspaces: [{ id: 'desk', displayName: 'Desk', windows: ['one', 'two'] }],
    avatars: { one: 'blob:window-one' }, rooms: {}, group: [], orders: [], quotas: {}, sessions: {},
    transport: 'ready', notice: '', setNotice() {}, send: async () => true, abort() {}, changeSession() {},
    loadSessions() {}, refreshOrders() {}, refreshCrew() {},
  };
  const compiled = (await build({
    entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'],
    loader: { '.md': 'text' }, plugins: [{
      name: 'renderer-boundaries',
      setup(build) {
        build.onResolve({ filter: /^\.\/deviceSource\.js$/ }, () => ({ path: 'devices', namespace: 'devices' }));
        build.onLoad({ filter: /.*/, namespace: 'devices' }, () => ({ contents: localSourceModule, loader: 'js' }));
        build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'root', namespace: 'capture' }));
        build.onResolve({ filter: /^\.\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'capture' }));
        build.onResolve({ filter: /\.css$/ }, () => ({ path: 'style', namespace: 'capture' }));
        build.onLoad({ filter: /.*/, namespace: 'capture' }, args => ({ contents: args.path === 'root'
          ? 'export const createRoot = () => ({ render(value) { globalThis.rendered = value; } });'
          : args.path === 'crew'
            ? `export default function useCrew() { return ${JSON.stringify(mock)}; }`
            : '', loader: 'js' }));
      },
    }],
  })).outputFiles[0].text;
  const context = { ...themeEnvironment,
    module: { exports: {} }, exports: {}, document: { getElementById: () => ({}) },
    require: name => name === 'react' ? clientReact : require(name),
  };
  vm.runInNewContext(compiled, context);
  const html = renderToStaticMarkup(context.rendered);

  assert.match(html, />Desk</);
  assert.equal((html.match(/class="window-row/g) || []).length, 2);
  assert.match(html, />Alpha</);
  assert.match(html, />Beta</);
  assert.match(html, /src="blob:window-one"/);
});
