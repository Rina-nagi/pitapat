const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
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

const repo = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(process.env.HOME, 'hub565-live-'));
const bin = path.join(root, 'bin'), sshDir = path.join(root, 'sshd');
const ids = ['local', 'one', 'two'], children = new Map(), owned = new Set(), commands = [], events = [];
let hub, devices, control;
for (const directory of [bin, sshDir, ...ids.map(id => path.join(root, id))]) fs.mkdirSync(directory, { recursive: true });
function json(file, value) { fs.writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 }); }
function executable(file, value) { fs.writeFileSync(file, value, { mode: 0o700 }); }
function command(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8' });
  assert.equal(result.status, 0, `${path.basename(file)}: ${result.stderr}`);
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
  child.kill('SIGTERM');
  await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 3000))]);
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await ended; }
}
function runtime(id) { return JSON.parse(fs.readFileSync(path.join(root, id, 'server.json'), 'utf8')); }
function connection(id) {
  const record = runtime(id);
  return { baseUrl: `http://127.0.0.1:${record.port}`, token: JSON.parse(fs.readFileSync(record.tokenFile, 'utf8')).token };
}
async function health(id) { return (await fetch(connection(id).baseUrl + '/healthz')).json(); }
async function startBackend(id) {
  const directory = path.join(root, id), record = path.join(directory, 'server.json');
  await stopChild(children.get(id));
  if (fs.existsSync(record)) fs.unlinkSync(record);
  const log = fs.openSync(path.join(directory, 'backend.log'), 'a');
  const child = spawn(process.execPath, [path.join(repo, 'bin/mousecrew-server.js'), 'run', '--data-dir', directory], {
    cwd: repo, env: { HOME: path.join(directory, 'home'), CLAUDE_CONFIG_DIR: path.join(directory, 'claude'),
      PATH: `${bin}:/opt/homebrew/bin:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8' }, stdio: ['ignore', log, log],
  });
  fs.closeSync(log); children.set(id, child); owned.add(child);
  await wait(async () => {
    if (!fs.existsSync(record)) return false;
    try { return (await health(id)).ok; } catch { return false; }
  }, `${id} backend ready`);
}
function configs(label) {
  console.log(label + '_HUB_STATE', JSON.stringify(hub.snapshot()));
  for (const id of ids) {
    const file = path.join(root, id, 'home-bridge.json');
    console.log(label + '_CONFIG', id, fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : 'null');
  }
}
async function connected(label) {
  await wait(async () => {
    await hub.changed();
    return hub.snapshot().devices.every(device => ['home', 'connected'].includes(device.state));
  }, label, 30000);
  configs(label);
}
async function main() {
  console.log('ISOLATED_ROOT', root);
  executable(path.join(bin, 'claude'), '#!/bin/sh\necho forbidden-real-model >&2\nexit 97\n');
  const worker = path.join(root, 'worker.js');
  fs.writeFileSync(worker, "let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>console.log('isolated fake model'));\n");
  json(path.join(root, 'scenario.json'), { running: false });
  const tailnet = path.join(bin, 'tailscale');
  executable(tailnet, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const root=${JSON.stringify(root)},args=process.argv.slice(2),who=path.basename(path.dirname(process.env.HOME));
const id=['one','two'].includes(who)?who:'local';
fs.appendFileSync(path.join(root,'tailscale-calls.jsonl'),JSON.stringify({id,args})+'\\n');
if(!JSON.parse(fs.readFileSync(path.join(root,'scenario.json'))).running){console.error('tailscale: command not found');process.exit(127);}
const host=id+'.tailnet.invalid',file=path.join(root,id,'fake-serve.json');
const config=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{TCP:{},Web:{}};
if(JSON.stringify(args)===JSON.stringify(['status','--json'])) console.log(JSON.stringify({BackendState:'Running',MagicDNSSuffix:'tailnet.invalid.',CurrentTailnet:{MagicDNSEnabled:true},Self:{DNSName:host+'.'},CertDomains:[host]}));
else if(JSON.stringify(args)===JSON.stringify(['serve','status','--json']))console.log(JSON.stringify(config));
else {
 let port;
 if(args.length===4&&args[0]==='serve'&&args[1]==='--bg'&&/^--https=\\d+$/.test(args[2])&&/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(args[3])){
  port=Number(args[2].slice(8));config.TCP[port]={HTTPS:true};config.Web[host+':'+port]={Handlers:{'/':{Proxy:args[3]}}};
 }else if(args.length===3&&args[0]==='serve'&&/^--https=\\d+$/.test(args[1])&&args[2]==='off'){
  port=Number(args[1].slice(8));delete config.TCP[port];delete config.Web[host+':'+port];
 }else{console.error('unexpected fake tailscale command');process.exit(97);}
 if(!Number.isInteger(port)||port<1||port>65535)process.exit(97);
 fs.writeFileSync(file,JSON.stringify(config),{mode:0o600});
}
`);
  for (const id of ids) {
    const directory = path.join(root, id);
    for (const name of ['home', 'claude', 'workspace']) fs.mkdirSync(path.join(directory, name));
    json(path.join(directory, 'config.json'), { host: '127.0.0.1', port: await findOpenPort(),
      dbPath: path.join(directory, 'mousecrew.db'), tokenFile: path.join(directory, 'auth.json') });
    json(path.join(directory, 'agents.json'), { workspaces: [{ id: `ws-${id}`, displayName: id, workDir: path.join(directory, 'workspace') }],
      agents: [{ id: `window-${id}`, displayName: id, workspace: `ws-${id}`, transport: 'local', runner: 'exec', permissions: 'never',
        workDir: path.join(directory, 'workspace'), exec: { command: process.execPath, args: [worker] } }] });
    const config = path.join(directory, 'home', '.config', 'mousecrew');
    fs.mkdirSync(path.dirname(config), { recursive: true }); fs.symlinkSync(directory, config, 'dir');
    await startBackend(id);
  }
  control = http.createServer(async (req, res) => {
    const id = req.url.split('/').at(-1);
    if (req.method !== 'POST' || !ids.includes(id)) { res.writeHead(400); res.end(); return; }
    try { await startBackend(id); res.end('ok'); } catch { res.writeHead(500); res.end('restart failed'); }
  });
  await new Promise(resolve => control.listen(0, '127.0.0.1', resolve));
  executable(path.join(bin, 'systemctl'), `#!${process.execPath}
const http=require('node:http');if(process.argv[3]==='show')console.log('LoadState=loaded');else if(process.argv[3]==='restart'){
const id=require('node:path').basename(require('node:path').dirname(process.env.HOME));const r=http.request('http://127.0.0.1:${control.address().port}/restart/'+id,{method:'POST'},s=>{s.resume();s.on('end',()=>process.exit(s.statusCode===200?0:1));});r.on('error',()=>process.exit(1));r.end();}
`);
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
  const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', log, log] });
  fs.closeSync(log); owned.add(sshd);
  const server = { connection: () => connection('local'), deviceStatus: () => ({ state: 'ready', capabilities: ['device-keys'] }),
    async restart() { await startBackend('local'); devices._emit(); } };
  const registry = new DeviceRegistry({ file: path.join(root, 'local', 'devices.json'), randomUUID: () => ids[registry.list().length + 1] });
  registry.add({ sshTarget: 'one', name: '甲台' }); registry.add({ sshTarget: 'two', name: '乙台' });
  devices = new DeviceService({ registry, server, socketRoot: path.join(root, 'sockets'), restartLocal: () => server.restart(), mainWindow: () => null,
    sendEvent() {}, Connection: class extends SshConnection {
      constructor(options) { super({ ...options, spawn(file, args, settings) {
        const actual = ['-F', path.join(sshDir, 'ssh_config'), ...args]; commands.push([file, ...actual]);
        return spawn(file, actual, settings);
      } }); }
    } });
  await devices.start();
  await wait(() => devices.hubDevices().every(device => device.state === 'ready'), 'SSH devices ready');
  const phoneServe = new PhoneServe({ userData: path.join(root, 'local'), port: () => runtime('local').port, commandPath: tailnet });
  hub = new HubService({ userData: path.join(root, 'local'), devices, server, phoneServe,
    sendEvent(state) { events.push({ t: Date.now(), state }); }, logger: message => console.log('HUB', message) });
  for (const [label, home] of [['SSH_LOCAL_MEMBER', 'one'], ['SSH_REMOTE_MEMBER', 'local'], ['SSH_RELAY', 'one']]) {
    await hub.set(home); await connected(label);
    assert.ok(hub.snapshot().devices.every(device => device.route !== 'tailnet'));
    for (const id of ids.filter(id => id !== home)) {
      const value = JSON.parse(fs.readFileSync(path.join(root, id, 'home-bridge.json'), 'utf8'));
      assert.match(value.privateUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/); assert.equal(value.privateUrl, value.publicUrl);
    }
  }
  json(path.join(root, 'scenario.json'), { running: true });
  const selecting = hub.set('one');
  await wait(() => hub.selection.snapshot().members.two?.route === 'tailnet', 'tailnet configuration committed');
  configs('TAILNET_BEFORE');
  const before = JSON.parse(fs.readFileSync(path.join(root, 'two', 'home-bridge.json'), 'utf8'));
  assert.match(before.privateUrl, /^https:\/\/one\.tailnet\.invalid:\d+\/$/);
  const bridge = await wait(async () => { try { const value = (await health('local')).homeBridge; return value?.error && value; } catch { return false; } }, 'fresh tailnet failure');
  console.log('TAILNET_BEFORE_HEALTH', JSON.stringify(bridge));
  assert.equal(['unauthorized', 'token_unreadable'].includes(bridge.error), false);
  await selecting; await connected('TAILNET_AFTER_FALLBACK');
  assert.equal(hub.selection.snapshot().members.two.route, 'ssh');
  assert.equal((await health('two')).homeBridge.connected, true);
  const servePort = hub.selection.snapshot().ports.one.serve.port;
  await hub.set('local'); await connected('SWITCH_BACK_LOCAL');
  const calls = fs.readFileSync(path.join(root, 'tailscale-calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(calls.some(call => call.id === 'one' && JSON.stringify(call.args) === JSON.stringify(['serve', `--https=${servePort}`, 'off'])));
  assert.equal(calls.some(call => call.args.includes('reset')), false);
  for (const call of calls) console.log('TAILSCALE_CALL', JSON.stringify(call));
  const pids = [...owned].filter(child => child.exitCode === null && child.signalCode === null).map(child => child.pid)
    .concat([...devices.connections.values()].flatMap(value => [...value.processes.keys()].map(child => child.pid)));
  const processLines = command('/bin/ps', ['-o', 'pid=,command=', '-p', pids.join(',')]);
  const evidence = JSON.stringify({ commands, events, calls }) + processLines;
  for (const id of ids) for (const file of [runtime(id).tokenFile, path.join(root, id, 'hub-device-key.json')]) {
    if (fs.existsSync(file)) assert.equal(evidence.includes(JSON.parse(fs.readFileSync(file, 'utf8')).token), false, 'secret absent from argv and HubState');
  }
  console.log('OWNED_PROCESS_COMMANDS\n' + processLines);
  console.log('HUB565_LIVE_PASS SSH_3_COMBINATIONS TAILNET_30S_FALLBACK SERVE_OFF_NO_RESET');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(async () => {
  json(path.join(root, 'events.json'), events); json(path.join(root, 'ssh-commands.json'), commands);
  await hub?.destroy(); await devices?.destroy(); control?.closeAllConnections(); control?.close();
  await Promise.all([...owned].map(stopChild));
});
