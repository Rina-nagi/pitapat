'use strict';

const fs = require('node:fs');
const path = require('node:path');
const [parent, milliseconds, root] = process.argv.slice(2);
fs.writeFileSync(path.join(root, 'native.child.json'), JSON.stringify({ pid: process.pid }));
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const deadline = Date.now() + Number(milliseconds);
while (Date.now() < deadline) {
  try { process.kill(Number(parent), 0); }
  catch (error) { if (error.code === 'ESRCH') break; throw error; }
  Atomics.wait(sleeper, 0, 0, Math.min(50, deadline - Date.now()));
}
