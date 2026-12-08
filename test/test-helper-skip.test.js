const test = require('node:test');
const assert = require('node:assert/strict');
const python = require('./system-python');
const shell = require('./agent-shell');

test('test helpers export false or a nonempty skip reason', () => {
  for (const [name, value] of Object.entries({ python: python.skip, toolPython: python.toolSkip, shell: shell.skip })) {
    assert.ok(value === false || (typeof value === 'string' && value.length > 0), `${name}: ${String(value)}`);
  }
});
