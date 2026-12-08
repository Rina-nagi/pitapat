import test from 'node:test';
import assert from 'node:assert/strict';
import { localClient } from './device-fixture.mjs';
test('project adapter uses documented envelopes, encoded names and displayed hash with bearer headers', async t => {
  const oldWindow=globalThis.window,oldFetch=globalThis.fetch;const calls=[];
  t.after(()=>{globalThis.window=oldWindow;globalThis.fetch=oldFetch;client.dispose()});
  globalThis.window={mousecrew:{connection:async()=>({baseUrl:'http://127.0.0.1:1234',token:'fixture-token'})}};
  const client=localClient(globalThis.window.mousecrew),{projectService}=client;
  globalThis.fetch=async(url,options)=>{calls.push({url,options});return Response.json({projects:[{name:'Desk'}],project:{name:'clean'},document:{contentHash:'viewed'}})};
  assert.equal((await projectService.list())[0].name,'Desk');assert.equal((await projectService.create('new')).name,'clean');
  assert.equal((await projectService.read('a/b','a #.md')).contentHash,'viewed');
  await projectService.confirm('a/b','a #.md','viewed');
  assert.equal(calls[3].url,'http://127.0.0.1:1234/api/project-tree/projects/a%2Fb/documents/a%20%23.md/confirm');assert.deepEqual(JSON.parse(calls[3].options.body),{contentHash:'viewed'});
  assert.ok(calls.every(c=>c.options.headers.Authorization==='Bearer fixture-token'&&c.options.redirect==='error'));assert.equal(calls[2].options.cache,'no-store');
  globalThis.fetch=async()=>Response.json({error:'Document changed',code:'document_changed'},{status:409});
  await assert.rejects(projectService.confirm('Desk','feature-map.md','old'),e=>e.status===409&&e.code==='document_changed');
});
