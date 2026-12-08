const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BackgroundTaskManager = require('../kit/core/background/task-manager');
const backgroundExtension = require('../kit/pi/background');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const sendBackgroundMessage = require('../src/lib/background-message');
const { normalizeAgent } = require('../src/config');
const CommandProcesses = require('./command-processes');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');

class BackgroundTaskFixture {
  static setup(t, callbacks = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-background-'));
    t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });
    const manager = new BackgroundTaskManager({
      ledgerPath: path.join(directory, 'tasks.json'),
      logDirectory: path.join(directory, 'logs'),
      cwd: directory,
      ...callbacks,
    });
    t.after(async () => manager.shutdown());
    return { manager, directory };
  }

  static piSetup(t, dependencies = {}) {
    const { extensionWritesPrompts = false, idleFromPi = false, ...runtimeDeps } = dependencies;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'background-pi-'));
    t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });
    const cfg = normalizeAgent({ id: 'pi-test', runner: 'pi', transport: 'local', workDir: directory,
      pi: { provider: 'provider-a', model: 'k3', sessionDir: path.join(directory, 'sessions'), extensions: [], args: [] } });
    const procs = [];
    let runningTurns = 0;
    const spawn = (command, args) => {
      const proc = createFakeProcess();
      const say = proc.say;
      proc.say = event => {
        if (event?.type === 'agent_start') runningTurns += 1;
        if (event?.type === 'agent_settled') runningTurns = Math.max(0, runningTurns - 1);
        return say.call(proc, event);
      };
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        process.nextTick(() => {
          proc.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          proc.emit('close', 0, null);
        });
        return proc;
      }
      procs.push(proc);
      return proc;
    };
    const rt = new AgentRuntime(cfg, {
      dataDir: directory, spawn, ...runtimeDeps,
      backgroundDeliver: (text, options) => sendBackgroundMessage({
        get: () => cfg,
        emit: (name, payload) => rt.emit(name, payload),
        runtime: () => rt,
        recordOrder() {},
        nameThread() {},
      }, cfg.id, text, options),
    });
    rt.ensureLocalSession();
    const events = [];
    const sent = [];
    const handlers = {};
    const tools = {};
    const context = { cwd: directory, isIdle: () => (idleFromPi ? runningTurns === 0 : !rt.currentJob && rt.state !== 'busy'), ui: { notify(message) {
      for (const signal of rt.runner.translate({ type: 'extension_ui_request', method: 'notify', message })) rt._handleSignal(signal);
    } } };
    rt.on('background-task', event => events.push(event));
    backgroundExtension({
      registerFlag() {},
      getFlag: name => name === 'mousecrew-background-ledger' ? path.join(directory, 'tasks.json') : path.join(directory, 'logs'),
      on: (name, fn) => { handlers[name] = fn; },
      registerTool: tool => { tools[tool.name] = tool; },
      sendMessage: (message, options = {}) => {
        sent.push([message, options]);
        // What pi itself does with sendMessage: the text becomes a prompt in this
        // process's stream — appended to the running turn for a follow-up.
        if (!extensionWritesPrompts) return;
        const proc = procs.at(-1);
        if (!proc) return;
        proc.written.push(`${JSON.stringify({ type: 'prompt', message: message.content, streamingBehavior: options.deliverAs })}\n`);
      },
    });
    handlers.session_start({}, context);
    t.after(async () => { await handlers.session_shutdown(); rt.destroy(); });
    const ready = (sessionId = 'pi-session') => procs.at(-1).say(piRpc.getState({ sessionId }));
    const prompts = () => procs.flatMap(proc => proc.written.flatMap(line => line.trim().split('\n'))
      .filter(Boolean).map(row => JSON.parse(row)).filter(row => row.type === 'prompt').map(row => row.message));
    return { directory, rt, events, sent, handlers, tools, context, procs, ready, prompts };
  }

  static waitFor(condition) {
    return CommandProcesses.waitFor(condition, process.platform === 'win32' ? 10000 : 3000);
  }
}

module.exports = BackgroundTaskFixture;
