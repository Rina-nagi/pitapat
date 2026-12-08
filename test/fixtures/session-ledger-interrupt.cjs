const fs = require('node:fs');
const { AgentRuntime } = require('../../src/lib/agent-runtime');
const { normalizeAgent } = require('../../src/config');

const root = process.argv[2];
const cfg = normalizeAgent({ id: 'tester', runner: 'claude', transport: 'local', workDir: root });
const rt = new AgentRuntime(cfg, { dataDir: root, spawn() { throw new Error('must not start a brain'); } });
const open = fs.promises.open;
fs.promises.open = async (...args) => {
  const handle = await open(...args);
  if (String(args[0]).startsWith(`${rt.sessionFile}.tmp-`)) {
    const write = handle.writeFile.bind(handle);
    handle.writeFile = async data => {
      const bytes = Buffer.from(data);
      await write(bytes.subarray(0, Math.floor(bytes.length / 2)));
      process.send({ partial: true });
      await new Promise(() => {});
    };
  }
  return handle;
};
process.on('message', () => {});
rt._handleSignal({ type: 'commands:replace', commands: [{ name: 'interrupted', execution: 'model' }] });
