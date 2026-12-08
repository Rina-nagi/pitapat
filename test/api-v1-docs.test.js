'use strict';

// 接口文档是生成的：名单、锁、事件表、录到的请求样子改了没重新生成，这里红。
// 「怎么接」里贴的手机版片段对源码逐字比，源码改了片段没跟上也红。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const docs = require('./api-v1-docs.js');
const { readRoutes } = require('../src/lib/api-v1.js');

const ROOT = path.join(__dirname, '..');
const CONNECT = path.join(ROOT, 'docs', 'api-v1', 'connect.zh-CN.md');
const SNIPPET = /<!-- 片段 (\S+) -->\n```\w*\n([\s\S]*?)\n```/g;

function copySources(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-docs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = {};
  for (const [name, file] of Object.entries(docs.SOURCES)) {
    sources[name] = path.join(dir, path.basename(file));
    fs.copyFileSync(file, sources[name]);
  }
  return sources;
}

function edit(file, change) {
  fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
}

function snippets(text) {
  return [...text.matchAll(SNIPPET)].map(([, file, code]) => ({ file, code }));
}

function mismatches(found, read) {
  return found.filter(({ file, code }) => !read(file).includes(code)).map(({ file }) => file);
}

const readSource = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('进版本的接口文档就是现在的名单、锁、事件表、请求样子生成出来的那份', () => {
  const committed = fs.readFileSync(docs.OUTPUT, 'utf8');
  assert.ok(committed === docs.render(), '接口文档过期：跑 npm run api-v1-docs 重新生成再提交');
});

test('请求样子、回包锁里录到的每一种读法，生成的文档里都有一段', () => {
  const rendered = new Set(readRoutes(docs.SOURCES.routes).flatMap(row => docs.keysOf(row).map(({ key }) => key)));
  const recorded = [docs.SOURCES.requests, docs.SOURCES.lock].flatMap(file => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))));
  assert.deepEqual(recorded.filter(key => !rendered.has(key)), [], '这几个录到了，文档里没写');
  assert.ok(recorded.some(key => key.endsWith('?limit')) && recorded.some(key => key.endsWith('?other')), '对照：分读法的 key 真录进去了');
});

test('名单加一行、锁改一格、事件表改一格，不重新生成就对不上；新口子列进「没发过」「没录到」', t => {
  const sources = copySources(t);
  const committed = fs.readFileSync(docs.OUTPUT, 'utf8');
  assert.equal(docs.render(sources), committed, '原样拷出来的源生成的跟进版本的一样');

  edit(sources.routes, text => `${text}GET\t/api/zz-new\t新加的口子\t\n`);
  const added = docs.render(sources);
  assert.notEqual(added, committed);
  assert.match(added, /### `GET \/api\/v1\/zz-new`\n\n新加的口子/);
  assert.match(added, /## 测试里没发过请求的口子\n\n(?:- `.*`\n)*- `GET \/api\/zz-new`/);
  assert.match(added, /## 回包样子还没录到的口子\n\n(?:- `.*`\n)*- `GET \/api\/zz-new`/);
  fs.copyFileSync(docs.SOURCES.routes, sources.routes);

  edit(sources.lock, text => {
    const lock = JSON.parse(text);
    lock['POST /api/phone/pair'].shape.f.token.t = ['number'];
    return JSON.stringify(lock);
  });
  assert.notEqual(docs.render(sources), committed, '锁里改了一个类型');
  fs.copyFileSync(docs.SOURCES.lock, sources.lock);

  edit(sources.events, text => text.replace('state:string\t-', 'state:number\t-'));
  assert.notEqual(docs.render(sources), committed, '事件表改了一格');
  fs.copyFileSync(docs.SOURCES.events, sources.events);

  assert.equal(docs.render(sources), committed, '改回去又对上了');
});

test('「怎么接」贴的每段片段都在源码里逐字找得到', () => {
  const found = snippets(fs.readFileSync(CONNECT, 'utf8'));
  assert.ok(found.length >= 4, '拿钥匙、连流、断线补、验签的片段都在');
  assert.deepEqual(mismatches(found, readSource), [], '这几份源码改了，「怎么接」里的片段没跟上');
});

test('片段比对真会响：每段对应的源码改一个字就红', () => {
  for (const snippet of snippets(fs.readFileSync(CONNECT, 'utf8'))) {
    const changed = readSource(snippet.file).replace(snippet.code, snippet.code.replace(/\S/, '#'));
    assert.deepEqual(mismatches([snippet], () => changed), [snippet.file]);
  }
});
