'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, utilityProcess } = require('electron');
const BackendStartup = require('../../desktop/main/BackendStartup');

const root = process.argv[2];
const file = path.join(root, 'result.json');
const result = { paths: {}, phases: [], rows: [] };
for (const [name, directory] of Object.entries({
  home: path.join(root, 'home'), userData: path.join(root, 'electron-data'), sessionData: path.join(root, 'electron-session'),
})) {
  fs.mkdirSync(directory, { recursive: true });
  app.setPath(name, directory);
  result.paths[name] = app.getPath(name);
}
app.dock?.hide();
let child;
let finishing = false;
let phase = 'starting';
let childExited = false;
let resolveExit;
const exited = new Promise(resolve => { resolveExit = resolve; });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const save = () => fs.writeFileSync(file, JSON.stringify(result));

async function finish(code, error) {
  if (finishing) return;
  finishing = true;
  clearTimeout(guard);
  if (error) result.error = error.stack || String(error);
  if (child && !childExited) {
    child.kill();
    await Promise.race([exited, delay(2_000)]);
  }
  result.childExited = childExited;
  save();
  app.exit(code);
}
const guard = setTimeout(() => finish(1, new Error('等 utility 度量结束，已等 45000ms；最后阶段 ' + phase)), 45_000);
process.on('SIGTERM', () => finish(1, new Error('fixture terminated')));

async function waitUntilReady() {
  const start = Date.now();
  while (true) {
    if (phase === 'ready') return;
    if (childExited || Date.now() - start >= 10_000) {
      throw new Error(`等 utility ready，已等 ${Date.now() - start}ms；最后阶段 ${phase}，exited=${childExited}`);
    }
    await delay(25);
  }
}

function sample() {
  const row = { at: Date.now(), phase, pid: child.pid };
  try {
    const metric = app.getAppMetrics().find(metric => metric.pid === child.pid);
    row.found = !!metric;
    row.type = metric?.type;
    row.cpu = metric?.cpu?.cumulativeCPUUsage;
  } catch (error) { row.readError = error.message; }
  result.rows.push(row);
  save();
  return row;
}

app.whenReady().then(async () => {
  child = utilityProcess.fork(path.join(__dirname, 'backend-startup-cpu-utility.cjs'), [], {
    cwd: root, env: process.env, stdio: 'pipe', serviceName: 'mousecrew-server',
  });
  child.stdout.resume();
  child.stderr.pipe(process.stderr);
  child.on('message', message => {
    phase = message.phase;
    result.phases.push({ phase, at: Date.now() });
    save();
  });
  child.once('exit', code => {
    childExited = true;
    result.exitCode = code;
    resolveExit();
  });
  await new Promise(resolve => child.once('spawn', resolve));
  await waitUntilReady();
  let row = sample();
  child.postMessage('busy');
  const start = Date.now();
  let idleStart;
  while (true) {
    if (row.phase === 'idle' && idleStart === undefined) idleStart = row.at;
    if (idleStart !== undefined && row.at - idleStart >= BackendStartup.IDLE_TIMEOUT_MS) break;
    if (childExited || row.at - start >= 40_000) {
      throw new Error(`等 utility 忙后静默 15 秒，已等 ${row.at - start}ms；最后一项 ${JSON.stringify(row)}`);
    }
    await delay(BackendStartup.SAMPLE_INTERVAL_MS);
    row = sample();
  }
  await finish(0);
}).catch(error => finish(1, error));
