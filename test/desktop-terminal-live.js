const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { app } = require('electron');
const TerminalService = require('../desktop/main/TerminalService');

const ROOT = path.join(__dirname, '..');
const userDataArg = process.argv.find(argument => argument.startsWith('--user-data='));
const homeArg = process.argv.find(argument => argument.startsWith('--home='));
const quick = process.argv.includes('--quick');

function stage(name) {
  process.stdout.write(`live_stage=${name}\n`);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function lastBetween(text, start, end) {
  const endIndex = text.lastIndexOf(end);
  const startIndex = text.lastIndexOf(start, endIndex);
  if (startIndex < 0 || endIndex < 0) return null;
  return text.slice(startIndex + start.length, endIndex);
}

function processCounts() {
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' }, (error, stdout) => {
      if (error) return reject(error);
      const lines = stdout.split('\n');
      resolve({
        sleep61234: lines.filter(line => /(^|\s)sleep 61234(\s|$)/.test(line)).length,
        sleep61235: lines.filter(line => /(^|\s)sleep 61235(\s|$)/.test(line)).length,
        sleep61236: lines.filter(line => /(^|\s)sleep 61236(\s|$)/.test(line)).length,
        sleep61237: lines.filter(line => /(^|[\s/])sleep 61237(\s|$)/.test(line)).length,
        sleep61239: lines.filter(line => /(^|[\s/])sleep 61239(\s|$)/.test(line)).length,
        sleep61240: lines.filter(line => /(^|[\s/])sleep 61240(\s|$)/.test(line)).length,
        sleep61241: lines.filter(line => /(^|[\s/])sleep 61241(\s|$)/.test(line)).length,
        sleep61242: lines.filter(line => /(^|[\s/])sleep 61242(\s|$)/.test(line)).length,
        sleep61246: lines.filter(line => /(^|[\s/])sleep 61246(\s|$)/.test(line)).length,
        sleep61247: lines.filter(line => /(^|[\s/])sleep 61247(\s|$)/.test(line)).length,
      });
    });
  });
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function processTerminal(pid) {
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'tty='], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'gone';
  }
}

async function main() {
  if (!userDataArg) throw new Error('--user-data=<temporary directory> is required');
  if (!homeArg) throw new Error('--home=<temporary directory> is required');
  const requestedHome = fs.realpathSync(path.resolve(homeArg.slice('--home='.length)));
  const systemHome = fs.realpathSync(os.userInfo().homedir);
  if (requestedHome === systemHome) {
    throw new Error('--home must not be the current system account home');
  }
  app.setPath('home', requestedHome);
  app.setPath('userData', path.resolve(userDataArg.slice('--user-data='.length)));
  const homeDir = app.getPath('home');
  const userData = app.getPath('userData');
  process.stdout.write(`terminalHome=${homeDir}\nuserData=${userData}\n`);
  fs.mkdirSync(userData, { recursive: true });
  stage('ready');
  const cwd = path.join(userData, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const helper = path.join(
    path.dirname(require.resolve('node-pty/package.json', { paths: [path.join(ROOT, 'desktop')] })),
    'prebuilds', `darwin-${process.arch}`, 'spawn-helper',
  );
  const helperExecutableBefore = Boolean(fs.statSync(helper).mode & 0o111);
  const window = new EventEmitter();
  const contents = new EventEmitter();
  contents.mainFrame = {};
  contents.isDestroyed = () => false;
  window.webContents = contents;
  window.isDestroyed = () => false;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const output = new Map();
  const service = new TerminalService({
    mainWindow: () => window,
    homeDir,
    remoteTerminal: () => { throw new Error('unexpected remote terminal'); },
    env: process.env,
    sendEvent(terminalEvent) {
      const state = output.get(terminalEvent.id) || { text: '', bytes: 0, exits: [] };
      output.set(terminalEvent.id, state);
      if (terminalEvent.type === 'data') {
        state.bytes += Buffer.byteLength(terminalEvent.data);
        state.text = state.limitTail
          ? (state.text + terminalEvent.data).slice(-4096)
          : state.text + terminalEvent.data;
      } else {
        state.exits.push(terminalEvent);
      }
    },
  });
  const waitFor = async (id, predicate, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(output.get(id) || { text: '', bytes: 0, exits: [] })) {
      if (Date.now() >= deadline) throw new Error(`terminal ${id} did not reach the expected output`);
      await delay(10);
    }
    return output.get(id);
  };
  const clear = id => { output.set(id, { text: '', bytes: 0, exits: [] }); };
  const command = (id, text) => service.write(event, id, `${text}\r`);
  let serviceDestroyed = false;
  let outsideProcess = null;
  let outsideState = null;
  let naturalChildPid = 0;
  let detachedChildPid = 0;
  let abnormalChildPid = 0;
  let continuationFirstPid = 0;
  let continuationSecondPid = 0;

  try {
    outsideProcess = spawn('/bin/sleep', ['61238'], { detached: true, stdio: 'ignore' });
    outsideProcess.unref();
    await delay(50);
    outsideState = {
      pid: outsideProcess.pid,
      terminal: processTerminal(outsideProcess.pid),
      aliveBefore: processAlive(outsideProcess.pid),
    };
    const terminal = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    stage('opened');
    clear(terminal.id);
    command(terminal.id, "stty -echo; printf 'REA%s\\n' DY");
    await waitFor(terminal.id, state => state.text.includes('READY'));
    clear(terminal.id);

    const word = `mou146-firefly-${Date.now()}`;
    command(terminal.id, `printf '${word.slice(0, -3)}%s\\n' '${word.slice(-3)}'`);
    const echoState = await waitFor(terminal.id, state => state.text.includes(word));
    stage('echo_received');
    const result = {
      shell: terminal.shell,
      cwd: terminal.cwd,
      parentAppEnvironmentCount: Object.keys(process.env).filter(name => (
        /^(npm_|MOUSECREW_|ELECTRON_|NODE_OPTIONS$|INIT_CWD$)/.test(name)
      )).length,
      parentNodeModulesPathCount: (process.env.PATH || '').split(':').filter(entry => (
        entry.includes('node_modules/.bin')
      )).length,
      helperExecutableBefore,
      helperExecutableAfter: Boolean(fs.statSync(helper).mode & 0o111),
      echoReceived: echoState.text.includes(word),
    };

    if (quick) {
      stage('closing');
      await service.close(event, terminal.id);
      stage('closed');
      result.quick = true;
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }

    clear(terminal.id);
    service.resize(event, terminal.id, 100, 30);
    command(terminal.id, "printf 'SIZE_%s' BEGIN; stty size; printf 'SIZE_%s\\n' DONE");
    const sizeState = await waitFor(terminal.id, state => state.text.includes('SIZE_DONE'));
    result.size = /30\s+100/.test(lastBetween(sizeState.text, 'SIZE_BEGIN', 'SIZE_DONE') || '')
      ? '30 100' : null;

    clear(terminal.id);
    command(terminal.id, 'sleep 100');
    await delay(200);
    const interruptAt = Date.now();
    service.write(event, terminal.id, '\u0003');
    command(terminal.id, "printf 'CTRL_%s\\n' DONE");
    await waitFor(terminal.id, state => state.text.includes('CTRL_DONE'), 2000);
    result.ctrlCStopMs = Date.now() - interruptAt;

    clear(terminal.id);
    const han = '汉'.repeat(10_000);
    command(terminal.id, "printf 'HAN_%s' BEGIN; printf '汉%.0s' {1..10000}; printf 'HAN_%s\\n' END");
    const hanState = await waitFor(terminal.id, state => state.text.includes('HAN_END'), 5000);
    const hanOutput = lastBetween(hanState.text, 'HAN_BEGIN', 'HAN_END') || '';
    result.hanCharacters = [...hanOutput].length;
    result.hanReplacementCharacters = [...hanOutput].filter(character => character === '\ufffd').length;
    result.hanExact = hanOutput === han;

    clear(terminal.id);
    command(terminal.id, "printf 'ENV_%s ' APP; env | grep -c -E '^(npm_|MOUSECREW_|ELECTRON_|NODE_OPTIONS|INIT_CWD)'; printf 'ENV_%s ' PATH; printf '%s\\n' \"$PATH\" | tr ':' '\\n' | grep -c 'node_modules/.bin'; printf 'ENV_%s\\n' DONE");
    const envState = await waitFor(terminal.id, state => state.text.includes('ENV_DONE'));
    result.appEnvironmentCount = Number.parseInt(
      [...envState.text.matchAll(/ENV_APP\s+(\d+)/g)].at(-1)?.[1], 10,
    );
    result.nodeModulesPathCount = Number.parseInt(
      [...envState.text.matchAll(/ENV_PATH\s+(\d+)/g)].at(-1)?.[1], 10,
    );

    clear(terminal.id);
    output.get(terminal.id).limitTail = true;
    const rssBefore = process.memoryUsage().rss;
    let rssPeak = rssBefore;
    const rssSamples = [];
    const sample = setInterval(() => {
      const rss = process.memoryUsage().rss;
      rssSamples.push(rss);
      rssPeak = Math.max(rssPeak, rss);
    }, 100);
    command(terminal.id, 'yes');
    await delay(10_000);
    const yesBytes = output.get(terminal.id).bytes;
    const yesInterruptAt = Date.now();
    service.write(event, terminal.id, '\u0003');
    command(terminal.id, "printf 'YES_%s\\n' DONE");
    await waitFor(terminal.id, state => state.text.includes('YES_DONE'), 2000);
    clearInterval(sample);
    const rssAfter = process.memoryUsage().rss;
    result.yes = {
      bytes: yesBytes,
      rssBefore,
      rssPeak,
      rssAfter,
      rssFirstHalfPeak: Math.max(rssBefore, ...rssSamples.slice(0, rssSamples.length / 2)),
      rssSecondHalfPeak: Math.max(rssBefore, ...rssSamples.slice(rssSamples.length / 2)),
      ctrlCStopMs: Date.now() - yesInterruptAt,
    };

    const resistant = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    const resistantPid = service.terminals.get(resistant.id).pty.pid;
    clear(resistant.id);
    command(resistant.id, "trap '' HUP TERM; printf 'RESIST_%s\\n' READY; sleep 61236");
    await waitFor(resistant.id, state => state.text.includes('RESIST_READY'));
    let resistantBefore = await processCounts();
    const resistantDeadline = Date.now() + 5000;
    while (resistantBefore.sleep61236 !== 1 && Date.now() < resistantDeadline) {
      await delay(10);
      resistantBefore = await processCounts();
    }
    const resistantShellAliveBefore = processAlive(resistantPid);
    const resistantCloseAt = Date.now();
    await service.close(event, resistant.id);
    const resistantState = output.get(resistant.id);
    const resistantAfter = await processCounts();
    result.resistantClose = {
      elapsedMs: Date.now() - resistantCloseAt,
      shellAliveBefore: resistantShellAliveBefore,
      shellAliveAfter: processAlive(resistantPid),
      sleepBefore: resistantBefore.sleep61236,
      sleepAfter: resistantAfter.sleep61236,
      exitEvents: resistantState.exits.length,
      exitSignal: resistantState.exits.at(-1)?.signal,
    };

    const nohup = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    const nohupShellPid = service.terminals.get(nohup.id).pty.pid;
    const nohupPidFile = path.join(userData, 'nohup.pid');
    clear(nohup.id);
    command(nohup.id, `/usr/bin/nohup /bin/sleep 61239 >/dev/null 2>&1 & echo $! > ${JSON.stringify(nohupPidFile)}`);
    let nohupChildPid = 0;
    let nohupBefore = await processCounts();
    const nohupDeadline = Date.now() + 5000;
    while ((!nohupChildPid || nohupBefore.sleep61239 !== 1) && Date.now() < nohupDeadline) {
      try {
        const contents = fs.readFileSync(nohupPidFile, 'utf8').trim();
        if (/^\d+$/.test(contents)) nohupChildPid = Number(contents);
      } catch {}
      nohupBefore = await processCounts();
      await delay(10);
    }
    const nohupShellAliveBefore = processAlive(nohupShellPid);
    const nohupChildAliveBefore = nohupChildPid > 0 && processAlive(nohupChildPid);
    await service.close(event, nohup.id);
    const nohupState = output.get(nohup.id);
    const nohupAfter = await processCounts();
    result.nohupClose = {
      shellAliveBefore: nohupShellAliveBefore,
      shellAliveAfter: processAlive(nohupShellPid),
      childAliveBefore: nohupChildAliveBefore,
      childAliveAfter: nohupChildPid > 0 && processAlive(nohupChildPid),
      sleepBefore: nohupBefore.sleep61239,
      sleepAfter: nohupAfter.sleep61239,
      exitEvents: nohupState.exits.length,
    };

    const orphan = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    const orphanShellPid = service.terminals.get(orphan.id).pty.pid;
    const orphanPidFile = path.join(userData, 'orphan.pid');
    clear(orphan.id);
    command(orphan.id, `/bin/sh -c 'trap "" HUP TERM; echo $$ > "$1"; exec /bin/sleep 61237' sh ${JSON.stringify(orphanPidFile)}`);
    let orphanChildPid = 0;
    let orphanBefore = await processCounts();
    const orphanDeadline = Date.now() + 5000;
    while ((!orphanChildPid || orphanBefore.sleep61237 !== 1) && Date.now() < orphanDeadline) {
      try {
        const contents = fs.readFileSync(orphanPidFile, 'utf8').trim();
        if (/^\d+$/.test(contents)) orphanChildPid = Number(contents);
      } catch {}
      orphanBefore = await processCounts();
      await delay(10);
    }
    const orphanShellAliveBefore = processAlive(orphanShellPid);
    const orphanChildAliveBefore = orphanChildPid > 0 && processAlive(orphanChildPid);
    await service.close(event, orphan.id);
    const orphanState = output.get(orphan.id);
    const orphanAfter = await processCounts();
    result.orphanClose = {
      shellAliveBefore: orphanShellAliveBefore,
      shellAliveAfter: processAlive(orphanShellPid),
      childAliveBefore: orphanChildAliveBefore,
      childAliveAfter: orphanChildPid > 0 && processAlive(orphanChildPid),
      sleepBefore: orphanBefore.sleep61237,
      sleepAfter: orphanAfter.sleep61237,
      exitEvents: orphanState.exits.length,
      exitCode: orphanState.exits.at(-1)?.exitCode,
      exitSignal: orphanState.exits.at(-1)?.signal,
    };

    const continuation = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    const continuationShellPid = service.terminals.get(continuation.id).pty.pid;
    const continuationFirstPidFile = path.join(userData, 'continuation-first.pid');
    const continuationSecondPidFile = path.join(userData, 'continuation-second.pid');
    const continuationSecondTtyFile = path.join(userData, 'continuation-second.tty');
    clear(continuation.id);
    command(continuation.id, `/bin/sh -c 'trap "" HUP TERM; echo $$ > "$1"; exec /bin/sleep 61246' sh ${JSON.stringify(continuationFirstPidFile)}; /bin/sh -c 'trap "" HUP TERM; echo $$ > "$1"; /bin/ps -p $$ -o tty= > "$2"; exec /bin/sleep 61247' sh ${JSON.stringify(continuationSecondPidFile)} ${JSON.stringify(continuationSecondTtyFile)}`);
    let continuationBefore = await processCounts();
    const continuationReadyDeadline = Date.now() + 5000;
    while ((!continuationFirstPid || continuationBefore.sleep61246 !== 1)
      && Date.now() < continuationReadyDeadline) {
      try {
        const contents = fs.readFileSync(continuationFirstPidFile, 'utf8').trim();
        if (/^\d+$/.test(contents)) continuationFirstPid = Number(contents);
      } catch {}
      continuationBefore = await processCounts();
      await delay(10);
    }
    const continuationShellTerminalBefore = processTerminal(continuationShellPid);
    await service.close(event, continuation.id);
    try {
      const contents = fs.readFileSync(continuationSecondPidFile, 'utf8').trim();
      if (/^\d+$/.test(contents)) continuationSecondPid = Number(contents);
    } catch {}
    let continuationSecondTerminalBefore = '';
    try {
      continuationSecondTerminalBefore = fs.readFileSync(
        continuationSecondTtyFile, 'utf8',
      ).trim();
    } catch {}
    const continuationAfter = await processCounts();
    const continuationState = output.get(continuation.id);
    result.continuationClose = {
      shellTerminalBefore: continuationShellTerminalBefore,
      secondTerminalBefore: continuationSecondTerminalBefore,
      shellAliveAfter: processAlive(continuationShellPid),
      firstPid: continuationFirstPid,
      firstAliveAfter: continuationFirstPid > 0 && processAlive(continuationFirstPid),
      secondPid: continuationSecondPid,
      secondAliveAfter: continuationSecondPid > 0 && processAlive(continuationSecondPid),
      firstSleepBefore: continuationBefore.sleep61246,
      firstSleepAfter: continuationAfter.sleep61246,
      secondSleepAfter: continuationAfter.sleep61247,
      exitEvents: continuationState.exits.length,
    };

    const natural = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    const naturalShellPid = service.terminals.get(natural.id).pty.pid;
    const naturalPidFile = path.join(userData, 'natural.pid');
    const naturalReleaseFile = path.join(userData, 'natural-release');
    clear(natural.id);
    command(natural.id, `unsetopt CHECK_JOBS; /bin/sh -c 'trap "" HUP TERM; echo $$ > "$1"; exec /bin/sleep 61240' sh ${JSON.stringify(naturalPidFile)} & while [ ! -e ${JSON.stringify(naturalReleaseFile)} ]; do /bin/sleep 0.01; done; exit`);
    let naturalBefore = await processCounts();
    const naturalReadyDeadline = Date.now() + 5000;
    while ((!naturalChildPid || naturalBefore.sleep61240 !== 1)
      && Date.now() < naturalReadyDeadline) {
      try {
        const contents = fs.readFileSync(naturalPidFile, 'utf8').trim();
        if (/^\d+$/.test(contents)) naturalChildPid = Number(contents);
      } catch {}
      naturalBefore = await processCounts();
      await delay(10);
    }
    const naturalShellTerminalBefore = processTerminal(naturalShellPid);
    const naturalChildTerminalBefore = processTerminal(naturalChildPid);
    fs.writeFileSync(naturalReleaseFile, 'exit');
    const naturalExitDeadline = Date.now() + 5000;
    while ((processAlive(naturalShellPid) || service.terminals.has(natural.id))
      && Date.now() < naturalExitDeadline) {
      await delay(10);
    }
    const naturalAfter = await processCounts();
    const naturalState = output.get(natural.id) || { exits: [] };
    result.naturalExit = {
      shellTerminalBefore: naturalShellTerminalBefore,
      childTerminalBefore: naturalChildTerminalBefore,
      shellAliveAfter: processAlive(naturalShellPid),
      childAliveAfter: naturalChildPid > 0 && processAlive(naturalChildPid),
      childTerminalAfter: processTerminal(naturalChildPid),
      sleepBefore: naturalBefore.sleep61240,
      sleepAfter: naturalAfter.sleep61240,
      trackedAfter: service.terminals.has(natural.id),
      exitEvents: naturalState.exits.length,
      exitCode: naturalState.exits.at(-1)?.exitCode,
      exitSignal: naturalState.exits.at(-1)?.signal,
    };

    const abnormal = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    const abnormalShellPid = service.terminals.get(abnormal.id).pty.pid;
    const abnormalPidFile = path.join(userData, 'abnormal.pid');
    clear(abnormal.id);
    command(abnormal.id, `/bin/sh -c 'trap "" HUP TERM; echo $$ > "$1"; exec /bin/sleep 61242' sh ${JSON.stringify(abnormalPidFile)} &`);
    let abnormalBefore = await processCounts();
    const abnormalReadyDeadline = Date.now() + 5000;
    while ((!abnormalChildPid || abnormalBefore.sleep61242 !== 1)
      && Date.now() < abnormalReadyDeadline) {
      try {
        const contents = fs.readFileSync(abnormalPidFile, 'utf8').trim();
        if (/^\d+$/.test(contents)) abnormalChildPid = Number(contents);
      } catch {}
      abnormalBefore = await processCounts();
      await delay(10);
    }
    const abnormalShellTerminalBefore = processTerminal(abnormalShellPid);
    const abnormalChildTerminalBefore = processTerminal(abnormalChildPid);
    process.kill(abnormalShellPid, 'SIGKILL');
    const abnormalExitDeadline = Date.now() + 5000;
    while ((processAlive(abnormalShellPid) || service.terminals.has(abnormal.id))
      && Date.now() < abnormalExitDeadline) {
      await delay(10);
    }
    const abnormalAfter = await processCounts();
    const abnormalState = output.get(abnormal.id) || { exits: [] };
    result.abnormalExit = {
      shellTerminalBefore: abnormalShellTerminalBefore,
      childTerminalBefore: abnormalChildTerminalBefore,
      shellAliveAfter: processAlive(abnormalShellPid),
      childAliveAfter: abnormalChildPid > 0 && processAlive(abnormalChildPid),
      sleepBefore: abnormalBefore.sleep61242,
      sleepAfter: abnormalAfter.sleep61242,
      trackedAfter: service.terminals.has(abnormal.id),
      exitEvents: abnormalState.exits.length,
      exitCode: abnormalState.exits.at(-1)?.exitCode,
      exitSignal: abnormalState.exits.at(-1)?.signal,
    };

    const detached = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    const detachedPidFile = path.join(userData, 'detached.pid');
    const detachFile = path.join(userData, 'detach-now');
    const detachScriptFile = path.join(userData, 'detach.py');
    const detachScript = [
      'import os,sys,time,signal',
      'child=os.fork()',
      'if child: os._exit(0)',
      'open(sys.argv[1],"w").write(str(os.getpid()))',
      'while not os.path.exists(sys.argv[2]): time.sleep(0.01)',
      'os.setsid()',
      'signal.signal(signal.SIGHUP,signal.SIG_IGN)',
      'signal.signal(signal.SIGTERM,signal.SIG_IGN)',
      'os.execl("/bin/sleep","sleep","61241")',
    ].join('\n');
    fs.writeFileSync(detachScriptFile, detachScript);
    clear(detached.id);
    command(detached.id, `/usr/bin/python3 ${JSON.stringify(detachScriptFile)} ${JSON.stringify(detachedPidFile)} ${JSON.stringify(detachFile)} &`);
    const detachedReadyDeadline = Date.now() + 5000;
    while (!detachedChildPid && Date.now() < detachedReadyDeadline) {
      try {
        const contents = fs.readFileSync(detachedPidFile, 'utf8').trim();
        if (/^\d+$/.test(contents)) detachedChildPid = Number(contents);
      } catch {}
      await delay(10);
    }
    await delay(350);
    const detachedTerminalBefore = processTerminal(detachedChildPid);
    fs.writeFileSync(detachFile, 'detach');
    let detachedCounts = await processCounts();
    const detachedDeadline = Date.now() + 5000;
    while ((processTerminal(detachedChildPid) !== '??' || detachedCounts.sleep61241 !== 1)
      && Date.now() < detachedDeadline) {
      detachedCounts = await processCounts();
      await delay(10);
    }
    const detachedTerminalAfter = processTerminal(detachedChildPid);
    await service.close(event, detached.id);
    result.activeDetached = {
      terminalBefore: detachedTerminalBefore,
      terminalAfter: detachedTerminalAfter,
      sleepBeforeClose: detachedCounts.sleep61241,
      aliveAfterTerminalClose: detachedChildPid > 0 && processAlive(detachedChildPid),
    };
    outsideState.aliveAfterTerminalClose = processAlive(outsideProcess.pid);

    const second = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    clear(terminal.id);
    clear(second.id);
    command(terminal.id, 'sleep 61234');
    command(second.id, 'sleep 61235');
    await delay(300);
    result.sleepBeforeClose = await processCounts();
    await service.close(event, terminal.id);
    await delay(300);
    result.sleepAfterOneClose = await processCounts();
    await service.destroy();
    serviceDestroyed = true;
    await delay(300);
    result.sleepAfterServiceExit = await processCounts();
    result.outsideSession = {
      ...outsideState,
      aliveAfterServiceExit: processAlive(outsideProcess.pid),
    };
    result.activeDetached.aliveAfterServiceExit = detachedChildPid > 0
      && processAlive(detachedChildPid);

    const rssGrowth = result.yes.rssPeak - result.yes.rssBefore;
    const lateRssGrowth = result.yes.rssSecondHalfPeak - result.yes.rssFirstHalfPeak;
    const accepted = result.helperExecutableAfter && result.echoReceived && result.size === '30 100'
      && result.parentAppEnvironmentCount > 0 && result.parentNodeModulesPathCount > 0
      && result.ctrlCStopMs < 2000 && result.hanExact && result.hanCharacters === 10_000
      && result.hanReplacementCharacters === 0 && result.appEnvironmentCount === 0
      && result.nodeModulesPathCount === 0 && result.yes.ctrlCStopMs < 2000
      && rssGrowth < 64 * 1024 * 1024 && lateRssGrowth < 16 * 1024 * 1024
      && result.resistantClose.elapsedMs >= 180 && result.resistantClose.shellAliveBefore
      && !result.resistantClose.shellAliveAfter && result.resistantClose.sleepBefore === 1
      && result.resistantClose.sleepAfter === 0 && result.resistantClose.exitEvents === 1
      && result.resistantClose.exitSignal === 9
      && result.nohupClose.shellAliveBefore && !result.nohupClose.shellAliveAfter
      && result.nohupClose.childAliveBefore && !result.nohupClose.childAliveAfter
      && result.nohupClose.sleepBefore === 1 && result.nohupClose.sleepAfter === 0
      && result.nohupClose.exitEvents === 1
      && result.orphanClose.shellAliveBefore && !result.orphanClose.shellAliveAfter
      && result.orphanClose.childAliveBefore && !result.orphanClose.childAliveAfter
      && result.orphanClose.sleepBefore === 1 && result.orphanClose.sleepAfter === 0
      && result.orphanClose.exitEvents === 1
      && result.continuationClose.shellTerminalBefore !== '??'
      && result.continuationClose.secondTerminalBefore
        === result.continuationClose.shellTerminalBefore
      && !result.continuationClose.shellAliveAfter
      && result.continuationClose.firstPid > 0 && !result.continuationClose.firstAliveAfter
      && result.continuationClose.secondPid > 0 && !result.continuationClose.secondAliveAfter
      && result.continuationClose.firstSleepBefore === 1
      && result.continuationClose.firstSleepAfter === 0
      && result.continuationClose.secondSleepAfter === 0
      && result.continuationClose.exitEvents === 1
      && result.naturalExit.shellTerminalBefore !== '??'
      && result.naturalExit.childTerminalBefore === result.naturalExit.shellTerminalBefore
      && !result.naturalExit.shellAliveAfter && result.naturalExit.childAliveAfter
      && result.naturalExit.childTerminalAfter === '??'
      && result.naturalExit.sleepBefore === 1 && result.naturalExit.sleepAfter === 1
      && !result.naturalExit.trackedAfter && result.naturalExit.exitEvents === 1
      && result.naturalExit.exitCode === 0 && result.naturalExit.exitSignal === 0
      && result.abnormalExit.shellTerminalBefore !== '??'
      && result.abnormalExit.childTerminalBefore === result.abnormalExit.shellTerminalBefore
      && !result.abnormalExit.shellAliveAfter && result.abnormalExit.childAliveAfter
      && result.abnormalExit.sleepBefore === 1 && result.abnormalExit.sleepAfter === 1
      && !result.abnormalExit.trackedAfter && result.abnormalExit.exitEvents === 1
      && result.abnormalExit.exitSignal === 9
      && result.activeDetached.terminalBefore !== '??'
      && result.activeDetached.terminalAfter === '??'
      && result.activeDetached.sleepBeforeClose === 1
      && result.activeDetached.aliveAfterTerminalClose
      && result.activeDetached.aliveAfterServiceExit
      && result.sleepBeforeClose.sleep61234 === 1 && result.sleepBeforeClose.sleep61235 === 1
      && result.sleepAfterOneClose.sleep61234 === 0 && result.sleepAfterOneClose.sleep61235 === 1
      && result.sleepAfterServiceExit.sleep61234 === 0 && result.sleepAfterServiceExit.sleep61235 === 0
      && result.sleepAfterServiceExit.sleep61240 === 1
      && result.sleepAfterServiceExit.sleep61242 === 1
      && result.outsideSession.terminal === '??' && result.outsideSession.aliveBefore
      && result.outsideSession.aliveAfterTerminalClose && result.outsideSession.aliveAfterServiceExit;
    process.stdout.write(`${JSON.stringify({ ...result, accepted })}\n`);
    if (!accepted) throw new Error('Terminal live acceptance failed');
  } finally {
    if (!serviceDestroyed) await service.destroy();
    if (naturalChildPid && processAlive(naturalChildPid)) process.kill(naturalChildPid, 'SIGKILL');
    if (abnormalChildPid && processAlive(abnormalChildPid)) process.kill(abnormalChildPid, 'SIGKILL');
    if (continuationFirstPid && processAlive(continuationFirstPid)) process.kill(continuationFirstPid, 'SIGKILL');
    if (continuationSecondPid && processAlive(continuationSecondPid)) process.kill(continuationSecondPid, 'SIGKILL');
    if (detachedChildPid && processAlive(detachedChildPid)) process.kill(detachedChildPid, 'SIGKILL');
    if (outsideProcess && processAlive(outsideProcess.pid)) outsideProcess.kill('SIGKILL');
  }
}

app.whenReady().then(main).then(
  () => app.quit(),
  error => {
    process.stderr.write(`${error.stack || error.message}\n`);
    app.exit(1);
  },
);
