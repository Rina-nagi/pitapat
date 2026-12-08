const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../src/server');
const { readRoutes } = require('../src/lib/api-v1');
const { manifest } = require('./api-v1-fixture.cjs');

const CASES = [
  ['名单不可读', file => file + '.missing', null, /:1: cannot read api v1 routes/],
  ['一行缺栏', file => file, () => 'method\tpath\tdescription\tflags\nGET\t/api/agents/status\n', /:2: expected four columns/],
  ['手标认不出', file => file, () => 'method\tpath\tdescription\tflags\nGET\t/api/agents/status\t状态\tunknown\n', /:2: unknown api v1 flag/],
  ['重复方法和路径', file => file, text => text + text.split('\n')[1] + '\n',
    new RegExp(`:${readRoutes().length + 2}: duplicate api v1 route`)],
];

for (const [name, target, transform, expected] of CASES) {
  test(`build 在${name}时报行号失败关闭，不跳过坏行`, t => {
    const file = manifest(t, transform || (text => text));
    assert.throws(() => build({ config: {}, agents: [] }, { apiV1RoutesFile: target(file) }), expected);
  });
}
