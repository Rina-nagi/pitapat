const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { shellQuote } = require('./shell-quote');
const HubService = require('../desktop/main/HubService');
const DeviceService = require('../desktop/main/DeviceService');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const SshConnection = require('../desktop/main/SshConnection');
const PhoneServe = require('../desktop/main/PhoneServe');
const findOpenPort = require('../desktop/main/findOpenPort');
const identity = require('../desktop/main/AppIdentity');

const repo = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(process.env.HOME, 'hub559-live-'));
const bin = path.join(root, 'bin'), sshDir = path.join(root, 'sshd');
const ids = ['local', 'one', 'two'], names = { local: '本机鼠', one: '甲鼠', two: '乙鼠' };
const children = new Map(), commands = [], events = [], owned = new Set(), forwardErrors = [];
let hub, devices, control, sshd;
for (const directory of [bin, sshDir, ...ids.map(id => path.join(root, id))]) fs.mkdirSync(directory, { recursive: true });
function json(file, value) { fs.writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 }); }
function executable(file, value) { fs.writeFileSync(file, value, { mode: 0o700 }); }
function command(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${path.basename(file)} failed: ${result.stderr}`);
  return result.stdout;
}
async function wait(predicate, label, milliseconds = 20000) {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) {
    const result = await predicate();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`timed out: ${label}`);
}
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise(resolve => child.once('exit', resolve));
  if (child.spawnfile.endsWith('/Electron')) {
    const actual = command('/bin/ps', ['-o', 'pid=,command=', '-p', String(child.pid)]);
    const dependencySource = path.resolve(fs.realpathSync(path.join(repo, 'desktop/node_modules')), '../..');
    assert.ok(actual.includes(path.join(repo, 'test/desktop-hub-electron-live.js'))
      && (dependencySource === fs.realpathSync(repo) || !actual.includes(`${dependencySource}${path.sep}`)));
  }
  child.kill('SIGTERM');
  await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 3000))]);
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await ended; }
}
async function startBackend(id, changePort = false) {
  const directory = path.join(root, id), runtime = path.join(directory, 'server.json');
  await stopChild(children.get(id));
  const configFile = path.join(directory, 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (changePort) { config.port = await findOpenPort(); json(configFile, config); }
  if (fs.existsSync(runtime)) fs.unlinkSync(runtime);
  const log = fs.openSync(path.join(directory, 'backend.log'), 'a');
  const child = spawn(process.execPath, [path.join(repo, 'bin/mousecrew-server.js'), 'run', '--data-dir', directory], {
    cwd: repo, env: { HOME: path.join(directory, 'home'), CLAUDE_CONFIG_DIR: path.join(directory, 'claude'),
      PATH: `${bin}:/opt/homebrew/bin:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8' }, stdio: ['ignore', log, log],
  });
  fs.closeSync(log); children.set(id, child); owned.add(child);
  await wait(async () => {
    if (!fs.existsSync(runtime)) return false;
    const value = JSON.parse(fs.readFileSync(runtime, 'utf8'));
    try { return (await fetch(`http://127.0.0.1:${value.port}/healthz`)).ok; } catch { return false; }
  }, `${id} backend ready`);
}
function runtime(id) { return JSON.parse(fs.readFileSync(path.join(root, id, 'server.json'), 'utf8')); }
function connection(id) {
  const record = runtime(id);
  return { baseUrl: `http://127.0.0.1:${record.port}`, token: JSON.parse(fs.readFileSync(record.tokenFile, 'utf8')).token };
}
async function api(id, route, body) {
  const value = connection(id);
  const response = await fetch(value.baseUrl + route, { method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${value.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal(response.status, 200, route);
  return response.json();
}
async function connected(label) {
  await wait(async () => {
    await hub.changed();
    const state = await hub.get();
    return state.devices.length && state.devices.every(item => ['home', 'connected'].includes(item.state));
  }, label, 30000);
  console.log(JSON.stringify({ label, t: Date.now(), state: await hub.get() }));
}
function securityEvidence(label) {
  console.log(`${label} SSH_AND_KEY_EVIDENCE`);
  for (const id of ids) {
    const keyFile = path.join(root, id, 'hub-device-key.json');
    if (!fs.existsSync(keyFile)) continue;
    const secret = JSON.parse(fs.readFileSync(keyFile, 'utf8')).token;
    assert.equal(JSON.stringify(commands).includes(secret), false);
    console.log(command('/bin/ls', ['-l', keyFile]).trim());
  }
  const pids = [...devices.connections.values()].flatMap(value => [...value.processes.keys()].map(child => child.pid));
  if (pids.length) console.log(command('/bin/ps', ['-o', 'pid=,command=', '-p', pids.join(',')]).trim());
}
async function main() {
  console.log(`ISOLATED_ROOT ${root}`);
  executable(path.join(bin, 'claude'), '#!/bin/sh\necho forbidden-real-model >&2\nexit 97\n');
  executable(path.join(bin, 'tailscale'), '#!/bin/sh\necho "tailscale: command not found" >&2\nexit 127\n');
  const worker = path.join(root, 'worker.js');
  fs.writeFileSync(worker, `const fs=require('node:fs');let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{const codes=[...new Set(input.match(/HUB559-[a-z0-9]+/g)||[])];fs.appendFileSync(process.argv[2],JSON.stringify({at:Date.now(),codes})+'\\n');console.log('假模型收到 '+codes.join(','));});`);
  for (const id of ids) {
    const directory = path.join(root, id);
    for (const name of ['home', 'claude', 'workspace']) fs.mkdirSync(path.join(directory, name));
    json(path.join(directory, 'config.json'), { host: '127.0.0.1', port: await findOpenPort(),
      dbPath: path.join(directory, 'mousecrew.db'), tokenFile: path.join(directory, 'auth.json') });
    const workspace = { id: `ws-${id}`, displayName: names[id], workDir: path.join(directory, 'workspace'),
      homeIdentity: { id: `window-${id}`, name: names[id], aliases: [names[id]] } };
    json(path.join(directory, 'agents.json'), { workspaces: [workspace], agents: ids.map(peer => peer === id ? {
      id: `window-${peer}`, displayName: names[peer], workspace: workspace.id, transport: 'local', runner: 'exec', permissions: 'never',
      homeIdentity: { id: `window-${peer}`, aliases: [names[peer]] }, workDir: workspace.workDir,
      exec: { command: process.execPath, args: [worker, path.join(root, `marks-${id}.jsonl`)] },
    } : { id: `window-${peer}`, displayName: names[peer], transport: 'terminal', terminal: { adapter: 'none' }, workDir: workspace.workDir }) });
    const config = path.join(directory, 'home', '.config', 'mousecrew');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.symlinkSync(directory, config, 'dir');
    await startBackend(id);
  }
  control = http.createServer(async (req, res) => {
    const id = req.url.split('/').at(-1);
    if (req.method !== 'POST' || !ids.includes(id)) { res.writeHead(400); res.end(); return; }
    try { await startBackend(id); res.end('ok'); } catch { res.writeHead(500); res.end('restart failed'); }
  });
  await new Promise(resolve => control.listen(0, '127.0.0.1', resolve));
  const controlUrl = `http://127.0.0.1:${control.address().port}`;
  executable(path.join(bin, 'systemctl'), `#!${process.execPath}\nconst http=require('node:http');const action=process.argv[3];if(action==='show'){console.log('LoadState=loaded');}else if(action==='restart'){const id=require('node:path').basename(require('node:path').dirname(process.env.HOME));const req=http.request('${controlUrl}/restart/'+id,{method:'POST'},res=>{res.resume();res.on('end',()=>process.exit(res.statusCode===200?0:1));});req.on('error',()=>process.exit(1));req.end();}\n`);
  command('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(sshDir, 'host')]);
  const port = await findOpenPort(), authorized = [], sshConfig = [];
  for (const id of ['one', 'two']) {
    const key = path.join(sshDir, id), remote = path.join(root, `remote-${id}`);
    command('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    executable(remote, `#!/bin/sh\nexport HOME=${shellQuote(path.join(root, id, 'home'))}\nexport PATH=${shellQuote(bin)}':/opt/homebrew/bin:/usr/bin:/bin'\nexec /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n`);
    authorized.push(`command="${remote}" ${fs.readFileSync(key + '.pub', 'utf8').trim()}`);
    sshConfig.push(`Host ${id}\n HostName 127.0.0.1\n Port ${port}\n User ${os.userInfo().username}\n IdentityFile ${key}\n IdentitiesOnly yes\n StrictHostKeyChecking no\n UserKnownHostsFile ${path.join(sshDir, 'known_hosts')}\n`);
  }
  fs.writeFileSync(path.join(sshDir, 'authorized'), authorized.join('\n') + '\n', { mode: 0o600 });
  const config = path.join(sshDir, 'config');
  fs.writeFileSync(config, `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${path.join(sshDir, 'host')}\nAuthorizedKeysFile ${path.join(sshDir, 'authorized')}\nPubkeyAuthentication yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nAllowTcpForwarding yes\nPidFile ${path.join(sshDir, 'pid')}\nLogLevel VERBOSE\n`);
  fs.writeFileSync(path.join(sshDir, 'ssh_config'), sshConfig.join('\n'));
  const log = fs.openSync(path.join(sshDir, 'sshd.log'), 'a');
  sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', log, log] });
  fs.closeSync(log); owned.add(sshd);
  const server = { connection: () => connection('local'), deviceStatus: () => ({ state: 'ready', capabilities: ['device-keys'] }),
    async restart() { await startBackend('local'); devices._emit(); } };
  const registry = new DeviceRegistry({ file: path.join(root, 'local', 'devices.json'), randomUUID: () => ids[registry.list().length + 1] });
  registry.add({ sshTarget: 'one', name: '甲台' }); registry.add({ sshTarget: 'two', name: '乙台' });
  devices = new DeviceService({ registry, server, socketRoot: path.join(root, 'sockets'), restartLocal: () => server.restart(), mainWindow: () => null, sendEvent() {},
    Connection: class extends SshConnection {
      constructor(options) { super({ ...options, spawn(file, args, settings) {
        const actual = ['-F', path.join(sshDir, 'ssh_config'), ...args];
        commands.push([file, ...actual]);
        const child = spawn(file, actual, settings);
        if (args.includes('forward')) child.stderr.on('data', value => forwardErrors.push(value.toString().trim()));
        return child;
      } }); }
    } });
  await devices.start();
  await wait(() => devices.hubDevices().every(device => device.state === 'ready'), 'SSH devices ready');
  const phoneServe = userData => new PhoneServe({ userData, port: () => runtime('local').port, commandPath: path.join(bin, 'tailscale') });
  const createHub = () => new HubService({ userData: path.join(root, 'local'), devices, server, phoneServe: phoneServe(path.join(root, 'local')),
    sendEvent(state) { events.push({ t: Date.now(), state }); }, logger: message => console.log('HUB:', message) });
  const occupied = net.createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  await assert.rejects(devices.hubSsh('two').openForward('R', occupied.address().port, runtime('one').port), { code: 'tunnel_failed' });
  occupied.close();
  console.log('OCCUPIED_R_RAW', forwardErrors.at(-1));
  const deniedPort = await findOpenPort(), deniedConfig = path.join(sshDir, 'denied-config'), deniedClient = path.join(sshDir, 'denied-client');
  fs.writeFileSync(deniedConfig, fs.readFileSync(config, 'utf8').replace(`Port ${port}\n`, `Port ${deniedPort}\n`).replace('AllowTcpForwarding yes', 'AllowTcpForwarding no').replace('/pid\n', '/denied-pid\n'));
  fs.writeFileSync(deniedClient, sshConfig.join('\n').replaceAll(`Port ${port}\n`, `Port ${deniedPort}\n`));
  const deniedLog = fs.openSync(path.join(sshDir, 'denied.log'), 'a');
  const deniedDaemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', deniedConfig], { stdio: ['ignore', deniedLog, deniedLog] });
  fs.closeSync(deniedLog); owned.add(deniedDaemon);
  const denied = new SshConnection({ id: 'denied', sshTarget: 'two', socketDir: path.join(root, 'ds'),
    requiredCapabilities: [], findOpenPort, onChange() {}, spawn(file, args, settings) {
      const child = spawn(file, ['-F', deniedClient, ...args], settings);
      child.stderr?.on('data', value => forwardErrors.push(value.toString().trim())); return child;
    } });
  try {
    await denied.start();
    await wait(() => denied.device().state === 'backend_down', 'denied SSH control ready', 10000);
    await assert.rejects(denied.openForward('R', await findOpenPort(), runtime('one').port), { code: 'tunnel_failed' });
    console.log('DENIED_FORWARD_RAW', JSON.stringify(forwardErrors.slice(-4)));
  } finally {
    console.log('DENIED_PROBE_STATE', JSON.stringify(denied.device()));
    console.log('DENIED_PROBE_STDERR', JSON.stringify(forwardErrors.slice(-8)));
    await denied.stop(); await stopChild(deniedDaemon);
  }
  const localOnlyPort = await findOpenPort(), localOnlyConfig = path.join(sshDir, 'local-only-config');
  const localOnlyClient = path.join(sshDir, 'local-only-client');
  fs.writeFileSync(localOnlyConfig, fs.readFileSync(config, 'utf8').replace(`Port ${port}\n`, `Port ${localOnlyPort}\n`)
    .replace('AllowTcpForwarding yes', 'AllowTcpForwarding local').replace('/pid\n', '/local-only-pid\n'));
  fs.writeFileSync(localOnlyClient, sshConfig.join('\n').replaceAll(`Port ${port}\n`, `Port ${localOnlyPort}\n`));
  const localOnlyLog = fs.openSync(path.join(sshDir, 'local-only.log'), 'a');
  const localOnlyDaemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', localOnlyConfig], { stdio: ['ignore', localOnlyLog, localOnlyLog] });
  fs.closeSync(localOnlyLog); owned.add(localOnlyDaemon);
  const restrictedData = path.join(root, 'restricted');
  const restrictedRegistry = new DeviceRegistry({ file: path.join(restrictedData, 'devices.json'), randomUUID: () => 'restricted' });
  restrictedRegistry.add({ sshTarget: 'two', name: '只许本地转发的设备' });
  const restrictedDevices = new DeviceService({ registry: restrictedRegistry, server, socketRoot: path.join(root, 'ls'),
    restartLocal: () => server.restart(), mainWindow: () => null, sendEvent() {}, Connection: class extends SshConnection {
      constructor(options) { super({ ...options, spawn(file, args, settings) {
        const child = spawn(file, ['-F', localOnlyClient, ...args], settings);
        if (args.includes('forward')) child.stderr.on('data', value => forwardErrors.push(value.toString().trim()));
        return child;
      } }); }
    } });
  let restrictedHub;
  try {
    await restrictedDevices.start();
    await wait(() => restrictedDevices.hubDevices().every(device => device.state === 'ready'), 'local-only devices ready');
    restrictedHub = new HubService({ userData: restrictedData, devices: restrictedDevices, server, phoneServe: phoneServe(restrictedData), sendEvent() {}, logger: message => console.log('RESTRICTED_HUB:', message) });
    const restrictedState = await restrictedHub.set('local');
    console.log('LOCAL_ONLY_FORWARD_STATE', JSON.stringify(restrictedState));
    const restrictedRow = restrictedState.devices.find(device => device.deviceId === 'restricted');
    assert.equal(restrictedRow.reason, 'tunnel_failed');
    assert.equal(restrictedRow.message, '这台不让在它上面开转发端口（可能 sshd 关了反向转发，也可能口都被占了）');
    console.log('LOCAL_ONLY_FORWARD_RAW', JSON.stringify(forwardErrors.slice(-3)));
    await restrictedHub.set(null);
  } finally { await restrictedHub?.destroy(); await restrictedDevices.destroy(); await stopChild(localOnlyDaemon); }
  hub = createHub();
  console.log('S1 SELECT SERVER HOME');
  await hub.set('one'); await connected('S1 connected');
  const code = `HUB559-${Math.random().toString(36).slice(2)}`;
  await api('one', '/api/group/chat', { message: `@本机鼠 ${code}` });
  await wait(() => fs.existsSync(path.join(root, 'marks-local.jsonl')) && fs.readFileSync(path.join(root, 'marks-local.jsonl'), 'utf8').includes(code), 'fresh secret reached local fake worker');
  console.log(`S1 FRESH_RECEIPT ${code}`);
  const view = await api('local', '/api/home-group');
  console.log(`S1 HOME_GROUP kind=${view.kind} messages=${view.messages?.length}`);
  assert.equal(view.kind, 'mousecrew');
  securityEvidence('S1');
  console.log('S2 SELECT LOCAL HOME');
  await hub.set('local'); await connected('S2 connected');
  const memberFile = path.join(root, 'two', 'home-bridge.json'), before = fs.readFileSync(memberFile, 'utf8');
  const oldPort = runtime('local').port, started = Date.now();
  await startBackend('local', true); devices._emit(); await connected('S2 retargeted after port change');
  assert.notEqual(runtime('local').port, oldPort);
  assert.equal(fs.readFileSync(memberFile, 'utf8'), before);
  console.log(`S2 PORT ${oldPort}->${runtime('local').port} reconnected_ms=${Date.now() - started}`);
  securityEvidence('S2');
  console.log('S3 SELECT SERVER HOME / RELAY');
  await hub.set('one'); await connected('S3 connected');
  assert.equal(hub.snapshot().devices.find(item => item.deviceId === 'two').route, 'relay');
  await hub.destroy();
  await wait(async () => !(await (await fetch(connection('two').baseUrl + '/healthz')).json()).homeBridge.connected, 'relay stops when coordinator stops');
  console.log('S3 COORDINATOR_STOP member_bridge_connected=false');
  hub = createHub(); await hub.changed(); await connected('S3 reopened and restored');
  securityEvidence('S3');
  json(path.join(root, 'events.json'), events);
  json(path.join(root, 'ssh-commands.json'), commands);
  assert.ok(events.some(event => event.state.devices.some(device => device.state === 'joining')));
  console.log('HUB559_LIVE_PASS S1 S2 S3');
  const appData = path.join(root, 'electronData'), appHome = path.join(root, 'electronHome');
  const userData = path.join(appData, identity.internalName);
  fs.mkdirSync(userData, { recursive: true }); fs.mkdirSync(appHome);
  for (const name of ['hub.json', 'devices.json', 'home-bridge.json', 'hub-device-key.json']) {
    fs.copyFileSync(path.join(root, 'local', name), path.join(userData, name));
  }
  await hub.destroy(); await devices.destroy(); hub = null; devices = null;
  await stopChild(children.get('local'));
  executable(path.join(bin, 'ssh'), `#!/bin/sh\necho $$ >> ${shellQuote(path.join(root, 'ssh-pids'))}\nexec /usr/bin/ssh -F ${shellQuote(path.join(sshDir, 'ssh_config'))} "$@"\n`);
  const electron = require('../desktop/node_modules/electron');
  const script = path.join(__dirname, 'desktop-hub-electron-live.js');
  const runElectron = async mode => {
    const environment = { HOME: appHome, CFFIXED_USER_HOME: appHome, CLAUDE_CONFIG_DIR: path.join(appHome, 'claude'), PATH: `${bin}:/opt/homebrew/bin:/usr/bin:/bin`,
      TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8', HUB559_LIVE_ROOT: root, ...(mode ? { HUB559_REOPEN: '1' } : {}) };
    console.log('ELECTRON_COMMAND env -i ' + Object.entries(environment).map(([name, value]) => `${name}=${value}`).join(' ') + ` ${electron} ${script}`);
    const child = spawn(electron, [script], { cwd: repo, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    owned.add(child); child.stdout.on('data', value => process.stdout.write(value)); child.stderr.on('data', value => process.stderr.write(value));
    const exitCode = await new Promise(resolve => child.once('exit', resolve));
    assert.equal(exitCode, 0, 'real Electron exit');
    assert.equal(spawnSync('/bin/ps', ['-o', 'pid=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim(), '');
    console.log(`ELECTRON_EXITED pid=${child.pid} exit=0`);
  };
  await runElectron(false);
  const relayBefore = fs.readFileSync(memberFile, 'utf8');
  await wait(async () => !(await (await fetch(connection('two').baseUrl + '/healthz')).json()).homeBridge.connected, 'real App quit disconnects the relay');
  console.log('REAL_APP_QUIT member_bridge_connected=false');
  await runElectron(true);
  assert.equal(fs.readFileSync(memberFile, 'utf8'), relayBefore);
  console.log('REAL_APP_REOPEN configs_unchanged=true relay_connected=true');
}
main().catch(error => {
  console.error(error.stack);
  if (hub) console.error('LAST_HUB_STATE', JSON.stringify(hub.snapshot()));
  process.exitCode = 1;
}).finally(async () => {
  json(path.join(root, 'events.json'), events);
  json(path.join(root, 'ssh-commands.json'), commands);
  await hub?.destroy();
  await devices?.destroy();
  control?.closeAllConnections(); control?.close();
  await Promise.all([...owned].map(stopChild));
});
