import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealthMonitor } from '../src/deviceHealth.js';
import { createLogStore, LOG_ROW_LIMIT } from '../src/deviceLogs.js';
const flush = async () => { for (let i=0;i<20;i++) await Promise.resolve(); };
const deferred = () => { let resolve,reject; const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject}; };
function timers() {
  const pending=new Map();let id=0;
  return { pending, schedule(fn,ms){pending.set(++id,{fn,ms});return id;}, cancel(key){pending.delete(key);}, async tick(ms){const tasks=[...pending].filter(([,x])=>ms===undefined||x.ms===ms);for(const [key,{fn}] of tasks){if(!pending.has(key))continue;pending.delete(key);fn();}await flush();} };
}
const rows=(start,count)=>Array.from({length:count},(_,i)=>({seq:start+i,ts:'2026-10-13T18:00:00Z',agent:null,level:'info',text:`line ${start+i}`}));
function logs(t,options={}) {
  const clock=timers(),calls=[],responses=[];
  const client={revision:()=>0, api(route,options){calls.push({route,options});const held=deferred();responses.push(held);return held.promise;}};
  const store=createLogStore(client,{...clock,limit:3,...options});t.after(store.dispose);
  const answer=async(entries,oldest=1,newest=entries.at(-1)?.seq??0)=>{responses.at(-1).resolve({entries,oldest,newest});await flush();};
  return {store,clock,calls,responses,answer,params:()=>new URL(calls.at(-1).route,'http://fixture').searchParams};
}
test('latest first, full tail pages advance by last returned seq, partial page advances global newest without gaps or duplicates',async t=>{
  const f=logs(t);f.store.setContext(true,0);assert.equal(f.params().has('after'),false);await f.answer(rows(1,3),1,3);
  await f.clock.tick();assert.equal(f.params().get('after'),'3');await f.answer(rows(4,3),1,10);
  await f.clock.tick();assert.equal(f.params().get('after'),'6');await f.answer(rows(7,3),1,10);
  await f.clock.tick();assert.equal(f.params().get('after'),'9');await f.answer(rows(10,1),1,20);
  await f.clock.tick();assert.equal(f.params().get('after'),'20');await f.answer([],1,20);
  assert.deepEqual(f.store.snapshot().entries.map(x=>x.seq),Array.from({length:10},(_,i)=>i+1));
});
test('tail deduplicates overlapping rows and keeps bounded latest rows',async t=>{
  const f=logs(t,{cap:5});f.store.setContext(true,0);await f.answer(rows(1,3));await f.clock.tick();await f.answer(rows(3,3),1,5);
  await f.clock.tick();await f.answer(rows(6,3),1,8);assert.deepEqual(f.store.snapshot().entries.map(x=>x.seq),[4,5,6,7,8]);
});
test('production row limit keeps newest two thousand rows',async t=>{
  const f=logs(t,{limit:500});f.store.setContext(true,0);await f.answer(rows(1,500));
  for(let i=501;i<=2501;i+=500){await f.clock.tick();await f.answer(rows(i,500));}
  assert.equal(f.store.snapshot().entries.length,LOG_ROW_LIMIT);assert.equal(f.store.snapshot().entries[0].seq,1001);assert.equal(f.store.snapshot().entries.at(-1).seq,3000);
});
test('filters combine, retain labelled rows on a miss, reuse cached rows on return and debounce search',async t=>{
  const f=logs(t);f.store.setContext(true,0);await f.answer(rows(1,3));
  const unfiltered = f.store.snapshot();
  f.store.setFilters({who:'agent:server'});
  let state = f.store.snapshot();
  assert.equal(state.entries, unfiltered.entries); assert.equal(state.dataSelection, unfiltered.selection);
  assert.notEqual(state.dataSelection, state.selection); assert.equal(state.readingSelection, state.selection);
  assert.equal(f.params().get('agent'),'server');assert.equal(f.params().has('server'),false);await f.answer(rows(2,1));
  f.store.setFilters({errors:true});assert.equal(f.params().get('level'),'warn');assert.equal(f.params().get('agent'),'server');await f.answer(rows(2,1));
  f.store.setFilters({who:'server'});assert.equal(f.params().get('server'),'1');assert.equal(f.params().has('agent'),false);await f.answer(rows(3,1));
  const count=f.calls.length;f.store.setFilters({q:'u'});f.store.setFilters({q:'unique word'});assert.equal(f.calls.length,count);assert.equal(f.store.snapshot().entries[0].seq,3); assert.equal(f.store.snapshot().readingSelection, f.store.snapshot().selection);
  assert.equal([...f.clock.pending.values()].filter(x=>x.ms===350).length,1);await f.clock.tick(350);assert.equal(f.calls.length,count+1);assert.equal(f.params().get('q'),'unique word');assert.equal(f.params().get('level'),'warn');assert.equal(f.params().has('after'),false);
  await f.answer([]);
  state = f.store.snapshot(); assert.equal(state.entries.length, 0); assert.equal(state.dataSelection, state.selection);
  f.store.setFilters({who:'',errors:false,q:''});
  state = f.store.snapshot(); assert.equal(state.entries, unfiltered.entries); assert.equal(state.dataSelection, state.selection);
});
test('filter changes and search wait through stale in-flight responses, never overlap',async t=>{
  const f=logs(t);f.store.setContext(true,0);f.store.setFilters({who:'agent:a'});f.store.setFilters({q:'word'});
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.signal.aborted,true);
  await f.answer(rows(1,3));assert.equal(f.calls.length,1);assert.equal(f.store.snapshot().entries.length,0);
  await f.clock.tick(350);assert.equal(f.calls.length,2);assert.equal(f.params().get('agent'),'a');assert.equal(f.params().get('q'),'word');
});
test('polling accepts an in-flight tail and keeps advancing without a follow control',async t=>{
  const f=logs(t);f.store.setContext(true,0);await f.answer(rows(1,3));await f.clock.tick();assert.equal(f.params().get('after'),'3');
  await f.answer(rows(4,3));assert.equal(f.clock.pending.size,1);assert.equal(f.store.snapshot().entries.length,6);
  await f.clock.tick();assert.equal(f.calls.length,3);assert.equal(f.params().get('after'),'6');await f.answer(rows(7,3));
  assert.deepEqual(f.store.snapshot().entries.map(x=>x.seq),[1,2,3,4,5,6,7,8,9]);
});
test('no overlapping polls; leaving aborts and ignores late rows; reconnect rereads latest',async t=>{
  const f=logs(t);f.store.setContext(true,0);await f.clock.tick();f.store.older();assert.equal(f.calls.length,1);
  f.store.setContext(false,1);assert.equal(f.calls[0].options.signal.aborted,true);await f.answer(rows(1,3));await f.clock.tick();assert.equal(f.calls.length,1);assert.equal(f.store.snapshot().entries.length,0);
  f.store.setContext(true,2);assert.equal(f.calls.length,2);assert.equal(f.params().has('after'),false);await f.answer(rows(10,3),1,12);
  f.store.dispose();await f.clock.tick();assert.equal(f.calls.length,2);
});
test('disposing while request is in flight has no late state notifications or timers',async t=>{
  const f=logs(t);let writes=0;f.store.subscribe(()=>writes++);f.store.setContext(true,0);const count=writes;f.store.dispose();await f.answer(rows(1,3));assert.equal(writes,count);assert.equal(f.clock.pending.size,0);
});
test('older uses earliest seq, prepends deduplicated rows and stops at start without stopping the tail timer',async t=>{
  const f=logs(t);f.store.setContext(true,0);await f.answer(rows(7,3),1,9);
  f.store.older();assert.equal(f.params().get('before'),'7');assert.equal(f.params().has('after'),false);assert.equal(f.clock.pending.size,1);await f.answer(rows(4,3),1,9);
  assert.deepEqual(f.store.snapshot().entries.map(x=>x.seq),[4,5,6,7,8,9]);f.store.older();assert.equal(f.params().get('before'),'4');await f.answer(rows(1,3),1,9);
  assert.equal(f.store.snapshot().atStart,true);const count=f.calls.length;f.store.older();assert.equal(f.calls.length,count);await f.clock.tick();assert.equal(f.calls.length,count+1);assert.equal(f.params().get('after'),'9');
});
test('older filtered short page means start even when global oldest differs; history also remains bounded',async t=>{
  const f=logs(t,{cap:4});f.store.setContext(true,0);await f.answer(rows(7,3),1,9);f.store.older();await f.answer(rows(4,2),1,9);
  assert.equal(f.store.snapshot().atStart,true);assert.deepEqual(f.store.snapshot().entries.map(x=>x.seq),[4,5,7,8]);
});
function logbookFixture(t, filtered = false) {
  const clock = timers(), calls = [], book = rows(1, filtered ? 10001 : 5000).map(entry => ({ ...entry, agent: entry.seq % 2 === 0 ? 'a' : null, level: entry.seq % 2 === 0 ? 'warn' : 'info', text: entry.seq % 2 === 0 ? 'needle' : 'other' }));
  const matches = entry => !filtered || entry.agent === 'a' && entry.level === 'warn' && entry.text.includes('needle');
  const client = { revision: () => 0, async api(route) {
    const query = new URL(route, 'http://fixture').searchParams; calls.push(query);
    assert.equal(query.get('limit'), '200');
    if (filtered) { assert.equal(query.get('agent'), 'a'); assert.equal(query.get('level'), 'warn'); assert.equal(query.get('q'), 'needle'); }
    const selected = book.filter(entry => matches(entry) && (!query.has('after') || entry.seq > Number(query.get('after'))) && (!query.has('before') || entry.seq < Number(query.get('before'))));
    return { entries: query.has('after') ? selected.slice(0, 200) : selected.slice(-200), oldest: book[0].seq, newest: book.at(-1).seq };
  } };
  const store = createLogStore(client, clock); t.after(store.dispose);
  if (filtered) store.setFilters({ who: 'agent:a', errors: true, q: 'needle' });
  return { store, clock, calls, book, expected: () => book.filter(matches).slice(-LOG_ROW_LIMIT).map(entry => entry.seq) };
}
for (const pages of [10, 14]) test(`production cap after ${pages} older pages restores evicted tail with no new logs, then appends a new log`, async t => {
  const f = logbookFixture(t); f.store.setContext(true, 0); await flush();
  assert.deepEqual(f.store.snapshot().entries.map(entry => entry.seq), rows(4801, 200).map(entry => entry.seq));
  for (let i = 0; i < pages; i++) { f.store.older(); await flush(); }
  const retained = f.store.snapshot().entries.map(entry => entry.seq);
  assert.equal(retained.length, 2000); assert.equal(retained.at(-1), 6800 - pages * 200);
  await f.clock.tick();
  assert.equal(f.calls.at(-1).get('after'), String(retained.at(-1)));
  for (let i = 0; i < pages - 9; i++) await f.clock.tick();
  assert.deepEqual(f.store.snapshot().entries.map(entry => entry.seq), f.expected());
  assert.equal(f.store.snapshot().entries.at(-1).seq, 5000);
  f.book.push(...rows(5001, 1)); await f.clock.tick();
  assert.deepEqual(f.store.snapshot().entries.map(entry => entry.seq), f.expected());
  assert.equal(f.store.snapshot().entries.at(-1).seq, 5001);
});
test('untrimmed history keeps the existing forward cursor, including a confirmed nonmatching global tail', async t => {
  const f = logbookFixture(t, true); f.store.setContext(true, 0); await flush();
  f.store.older(); await flush(); const retained = f.store.snapshot().entries.map(entry => entry.seq);
  assert.equal(retained.length, 400); assert.equal(retained.at(-1), 10000);
  await f.clock.tick(); assert.equal(f.calls.at(-1).get('after'), '10001');
  assert.deepEqual(f.store.snapshot().entries.map(entry => entry.seq), retained);
});
test('the next tail polls recover the production cap and include logs arriving during older reads', async t => {
  const f = logbookFixture(t); f.store.setContext(true, 0); await flush();
  for (let i = 0; i < 10; i++) { f.store.older(); await flush(); }
  assert.equal(f.store.snapshot().entries.at(-1).seq, 4800); assert.equal(f.clock.pending.size, 1);
  f.book.push(...rows(5001, 1)); await f.clock.tick();
  assert.equal(f.calls.at(-1).get('after'), '4800'); await f.clock.tick();
  assert.deepEqual(f.store.snapshot().entries.map(entry => entry.seq), f.expected());
  assert.equal(f.store.snapshot().entries.length, 2000); assert.equal(f.store.snapshot().entries[0].seq, 3002); assert.equal(f.store.snapshot().entries.at(-1).seq, 5001);
});
test('filtered cap recovery fills every evicted matching row and arrivals despite global newest being unmatched', async t => {
  const f = logbookFixture(t, true); f.store.setContext(true, 0); await flush();
  for (let i = 0; i < 12; i++) { f.store.older(); await flush(); }
  assert.equal(f.store.snapshot().entries.length, 2000); assert.equal(f.store.snapshot().entries.at(-1).seq, 8800);
  f.book.push({ ...rows(10002, 1)[0], agent: 'a', level: 'warn', text: 'needle' }, rows(10003, 1)[0]);
  await f.clock.tick(); assert.equal(f.calls.at(-1).get('after'), '8800');
  for (let i = 0; i < 4; i++) await f.clock.tick();
  assert.deepEqual(f.store.snapshot().entries.map(entry => entry.seq), f.expected());
  assert.equal(f.store.snapshot().entries.at(-1).seq, 10002); assert.equal(f.calls.at(-1).get('after'), '10003');
});
test('a scheduled poll does not overlap an older read and then uses its retained tail', async t => {
  const f = logs(t, { cap: 4 }); f.store.setContext(true, 0); await f.answer(rows(7, 3), 1, 9);
  f.store.older(); const count = f.calls.length; await f.clock.tick(); assert.equal(f.calls.length, count); assert.equal(f.clock.pending.size, 1);
  await f.answer(rows(4, 3), 1, 9); await f.clock.tick(); assert.equal(f.params().get('after'), '7');
  await f.answer(rows(8, 2), 1, 9); assert.deepEqual(f.store.snapshot().entries.map(entry => entry.seq), [6, 7, 8, 9]);
});
test('400 uses backend Chinese error; other failures are human and retry next interval',async t=>{
  const f=logs(t);f.store.setContext(true,0);f.responses[0].reject(Object.assign(Error('参数不对，请重试'),{status:400}));await flush();assert.equal(f.store.snapshot().error,'参数不对，请重试');
  await f.clock.tick();f.responses[1].reject(Error('private network detail'));await flush();assert.equal(f.store.snapshot().error,'日志暂时没读到，稍后会再试。');await f.clock.tick();await f.answer(rows(1,1));assert.equal(f.store.snapshot().error,'');
});
function health(t) {
  const clock=timers(),calls=[],listeners=new Set();let device={id:'A',name:'甲',state:'ready'},revision=0,monotonic=10;
  const client={device:()=>device,revision:()=>revision,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},health(options){const held=deferred();calls.push({...held,options});return held.promise;}};
  const monitor=createHealthMonitor(client,{...clock,now:()=>monotonic});monitor.start();t.after(monitor.dispose);
  return {monitor,clock,calls,listeners,now(value){monotonic=value;},change(state){device={...device,state};revision++;listeners.forEach(fn=>fn());}};
}
test('health samples server time, one in flight, clears on down and resumes without stale response writes',async t=>{
  const f=health(t);f.monitor.setActive(true);await f.clock.tick();assert.equal(f.calls.length,1);
  f.calls[0].resolve({ok:true,now:'2026-10-13T18:00:00Z',startedAt:'2026-10-13T17:00:00Z',capabilities:['logs']});await flush();assert.equal(f.monitor.snapshot().clock.receivedAt,10);
  await f.clock.tick();assert.equal(f.calls.length,2);f.change('backend_down');assert.equal(f.monitor.snapshot().health,null);assert.equal(f.calls[1].options.signal.aborted,true);
  f.change('ready');assert.equal(f.calls.length,2);f.calls[1].resolve({old:true});await flush();assert.equal(f.calls.length,3);assert.equal(f.monitor.snapshot().health,null);
  f.calls[2].resolve({ok:true,capabilities:[]});await flush();assert.equal(f.monitor.snapshot().health.ok,true);
});
test('health inactive or disconnected never polls; dispose cancels timers and late notifications',async t=>{
  const f=health(t);await f.clock.tick();assert.equal(f.calls.length,0);f.change('offline');f.monitor.setActive(true);await f.clock.tick();assert.equal(f.calls.length,0);
  f.change('ready');f.monitor.setActive(false);f.calls[0].resolve({ok:true});await flush();assert.equal(f.monitor.snapshot().health,null);assert.equal(f.clock.pending.size,0);assert.equal(f.calls.length,1);
  f.monitor.setActive(true);let writes=0;f.monitor.subscribe(()=>writes++);f.monitor.dispose();f.calls[1].resolve({ok:true});await flush();assert.equal(writes,0);assert.equal(f.listeners.size,0);assert.equal(f.clock.pending.size,0);
});
test('health failures retry without raw error text',async t=>{
  const f=health(t);f.monitor.setActive(true);f.calls[0].reject(Error('private'));await flush();assert.equal(f.monitor.snapshot().error,'暂时读不到后台状态，稍后会再试。');await f.clock.tick();assert.equal(f.calls.length,2);
});
