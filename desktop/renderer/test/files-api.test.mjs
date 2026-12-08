import test from 'node:test';
import assert from 'node:assert/strict';
import { localClient } from './device-fixture.mjs';

test('file adapter uses authenticated no-store reads and encoded location/path; errors keep codes', async t => {
  const oldWindow = globalThis.window, oldFetch = globalThis.fetch, calls = [];
  t.after(() => { globalThis.window = oldWindow; globalThis.fetch = oldFetch; client.dispose(); });
  globalThis.window = { mousecrew: { connection: async () => ({ baseUrl: 'http://127.0.0.1:1234', token: 'fixture-token' }) } };
  const client = localClient(globalThis.window.mousecrew), { fileService } = client;
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return Response.json({ locations: [{ id: 'projects' }], entries: [], type: 'text', content: 'fixture' }); };
  assert.equal((await fileService.locations())[0].id, 'projects');
  assert.deepEqual((await fileService.directory('workspace:a #', '子目录/a+b')).entries, []);
  assert.equal((await fileService.file('workspace:a #', '子目录/a+b')).content, 'fixture');
  for (const call of calls) {
    assert.equal(call.options.headers.Authorization, 'Bearer fixture-token');
    assert.equal(call.options.cache, 'no-store'); assert.equal(call.options.redirect, 'error'); assert.equal(call.options.body, undefined);
  }
  const url = new URL(calls[2].url); assert.equal(url.searchParams.get('location'), 'workspace:a #'); assert.equal(url.searchParams.get('path'), '子目录/a+b');
  globalThis.fetch = async () => Response.json({ error: 'Changed', code: 'path_changed' }, { status: 409 });
  await assert.rejects(fileService.file('projects', 'a.txt'), error => error.code === 'path_changed' && error.status === 409);
  const controller = new AbortController();
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } }); };
  const image = await fileService.image('workspace:a #', '子目录/image+.png', { signal: controller.signal });
  const imageCall = calls.at(-1), imageUrl = new URL(imageCall.url);
  assert.equal(imageUrl.pathname, '/api/files/image'); assert.equal(imageUrl.searchParams.get('location'), 'workspace:a #'); assert.equal(imageUrl.searchParams.get('path'), '子目录/image+.png');
  assert.equal(imageCall.options.signal, controller.signal); assert.equal(imageCall.options.cache, 'no-store'); assert.equal(imageCall.options.redirect, 'error'); assert.equal(imageCall.options.headers.Authorization, 'Bearer fixture-token');
  assert.equal(image.type, 'image/png'); assert.equal(image.size, 4);
  globalThis.fetch = async () => Response.json({ error: 'Too large', code: 'too_large' }, { status: 413 });
  await assert.rejects(fileService.image('projects', 'large.png'), error => error.code === 'too_large' && error.status === 413);
});
