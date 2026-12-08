const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const RemoteInstallRun = require('../../desktop/main/RemoteInstallRun');
const ServerBundleCache = require('../../desktop/main/ServerBundleCache');
const serverBundle = require('../../desktop/main/serverBundle');
const verifyRemoteInstall = require('../../desktop/main/verifyRemoteInstall');

const systemctl = `
case "$2" in
  is-system-running) echo running;;
  show)
    if [ "$3" = --all ]; then
      if [ -f "$FIXTURE/effective" ]; then
        cat "$FIXTURE/effective"
      elif [ -f "$UNIT" ]; then
        args=$(sed -n 's/^ExecStart=//p' "$UNIT" | tr -d '"')
        node=$(printf '%s\n' "$args" | cut -d ' ' -f 1)
        printf 'LoadState=loaded\\nFragmentPath=%s\\nDropInPaths=\\nNeedDaemonReload=no\\n' "$UNIT"
        printf 'ExecStart={ path=%s ; argv[]=%s ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\\n' "$node" "$args"
      else
        printf 'LoadState=not-found\\nFragmentPath=\\nDropInPaths=\\nNeedDaemonReload=no\\n'
      fi
      exit 0
    fi
    case "$5" in
      MainPID) cat "$FIXTURE/pid" 2>/dev/null || echo 0;;
      ActiveState,Result,NRestarts)
        echo 'diagnostic systemctl' >> "$FIXTURE/trace"
        printf 'ActiveState=failed\\nResult=exit-code\\nNRestarts=3\\n';;
      *) exit 98;;
    esac;;
  *) exit 98;;
esac
`;

const loginctl = `
case "$1" in
  enable-linger) echo 'enable-linger' >> "$FIXTURE/trace"; [ "$#" = 2 ];;
  show-user) cat "$FIXTURE/linger";;
  *) exit 98;;
esac
`;

const cli = String.raw`
version=$1
shift
[ "$1" = service ] || exit 98
case "$2" in
  install)
    printf 'install %s\n' "$version" >> "$FIXTURE/trace"
    if [ -f "$FIXTURE/refuse-write" ]; then exit 1; fi
    printf '%s\n' 'arbitrary CLI output, not an identity'
    base=$(cd "$(dirname "$0")/../.." && pwd -P)
    printf 'ExecStart="%s/node/bin/node" "%s/server/bin/mousecrew-server.js" run\n' "$base" "$base" > "$UNIT"
    if grep -Fxq "$version" "$FIXTURE/bad"; then
      printf '{"at":"fixture","version":"%s","code":"EADDRINUSE","message":"fixture port failed","stack":"fixture"}\n' "$version" > "$DATA/last-start-failure.json"
      printf '0\n' > "$FIXTURE/pid"
      rm -f "$FIXTURE/health"
    else
      rm -f "$DATA/last-start-failure.json"
      printf '5217\n' > "$FIXTURE/pid"
      printf '{"pid":5217}\n' > "$DATA/server.json"
      printf '%s\n' "$version" > "$FIXTURE/health"
    fi;;
  uninstall)
    printf 'uninstall %s\n' "$version" >> "$FIXTURE/trace"
    rm -f "$UNIT" "$FIXTURE/health" "$FIXTURE/pid";;
  *) exit 98;;
esac
exit 0
`;

function executable(file, text) {
  fs.writeFileSync(file, `#!/bin/sh\n${text}`, { mode: 0o700 });
}

function bundle(f, version, change = {}) {
  const names = serverBundle.forVersion(version);
  const { name, platform, arch, stem } = names;
  const manifest = { name, version, platform, arch, node: '22.0.0', pi: '1.0.0', commit: 'fixture' };
  const folder = fs.mkdtempSync(path.join(f.root, 'bundle-'));
  const top = path.join(folder, stem);
  for (const dir of ['node/bin', 'pi', 'server/bin']) fs.mkdirSync(path.join(top, dir), { recursive: true });
  executable(path.join(top, 'node/bin/node'), 'exec /bin/sh "$@"\n');
  fs.writeFileSync(path.join(top, 'server/bin/mousecrew-server.js'), `set -- '${version}' "$@"\n${cli}`);
  fs.writeFileSync(path.join(top, 'BUNDLE.json'), JSON.stringify({ ...manifest, ...change.embedded }));
  if (change.extraTop) fs.writeFileSync(path.join(folder, 'extra'), 'not allowed');
  const archive = path.join(f.root, names.archive);
  execFileSync('tar', ['-cJf', archive, '-C', folder, stem, ...(change.extraTop ? ['extra'] : [])]);
  const bytes = fs.readFileSync(archive);
  Object.assign(manifest, { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, unpackedSize: 16_384 });
  f.assets.set(names.manifest, JSON.stringify(manifest));
  f.assets.set(names.archive, bytes);
  return { names, manifest, file: archive };
}

async function linuxFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitapat-linux-'));
  const home = path.join(root, 'fake-home');
  const data = path.join(home, '.config/mousecrew');
  const unit = path.join(home, '.config/systemd/user/mousecrew-server.service');
  const bin = path.join(root, 'bin');
  const resourcesPath = path.join(root, 'resources');
  for (const directory of [bin, data, path.dirname(unit), resourcesPath]) fs.mkdirSync(directory, { recursive: true });
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: '/bin/sh', FIXTURE: root, DATA: data, UNIT: unit };
  executable(path.join(bin, 'systemctl'), systemctl);
  executable(path.join(bin, 'loginctl'), loginctl);
  executable(path.join(bin, 'journalctl'), `echo 'diagnostic journal' >> "$FIXTURE/trace"; printf 'fixture stopped\\n'`);
  fs.writeFileSync(path.join(root, 'bad'), '');
  fs.writeFileSync(path.join(root, 'linger'), 'Linger=no\n');
  fs.writeFileSync(path.join(data, 'keep.json'), 'untouched');
  fs.writeFileSync(path.join(resourcesPath, 'app-update.yml'), 'provider: github\nowner: fixture\nrepo: test\n');
  const health = path.join(root, 'health');
  const server = http.createServer((req, res) => req.url === '/healthz' && fs.existsSync(health)
    ? res.end(JSON.stringify({ version: fs.readFileSync(health, 'utf8').trim() })) : res.writeHead(503).end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  let state = { state: 'backend_down', version: null };
  const readbacks = [];
  const connection = { device: () => state, async retry() {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    const version = response.ok ? (await response.json()).version : null;
    state = { state: response.ok ? 'ready' : 'backend_down', version };
    readbacks.push(state);
  } };
  const remoteRoot = path.join(home, '.local/share/mousecrew/server');
  const transport = { executable: '/bin/sh', args: ['-c'], target: 'fixture-host', environmentPath: env.PATH, isCurrent: () => true,
    spawn: (executable, args, options) => spawn(executable, ['-c', args.at(-1)], { ...options, env }), terminate: child => child.kill() };
  const assets = new Map();
  const cache = new ServerBundleCache({ userData: path.join(root, 'app'), resourcesPath,
    fetch: async url => new Response(assets.get(url.split('/').at(-1))) });
  const f = { root, home, data, unit, remoteRoot, env, transport, assets, readbacks, connection,
    versions: path.join(remoteRoot, 'versions'),
    trace: () => fs.existsSync(path.join(root, 'trace')) ? fs.readFileSync(path.join(root, 'trace'), 'utf8').trim().split('\n') : [],
    effective: (fields) => fs.writeFileSync(path.join(root, 'effective'),
      Object.entries(fields).map(([key, value]) => `${key}=${value}\n`).join('')),
    bad: (...versions) => fs.writeFileSync(path.join(root, 'bad'), versions.join('\n') + '\n'),
    bundle: (version, change) => bundle(f, version, change),
    run: async (appVersion, action, override = {}) => {
      const steps = [], snapshots = [], controller = new AbortController();
      const run = new RemoteInstallRun({ connection, transport, cache, appVersion, action, controller,
        step: value => steps.push(value), readBack: value => snapshots.push(value), bytes() {},
        verify: (target, link, version, signal) => verifyRemoteInstall(target, link, version, signal, 2300), ...override });
      return { result: await run.run(), steps, snapshots };
    },
  };
  return f;
}

module.exports = linuxFixture;
