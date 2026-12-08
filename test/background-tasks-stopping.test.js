const test = require('node:test');
const assert = require('node:assert');
const { setup, waitFor } = require('./BackgroundTaskFixture');
const CommandProcesses = require('./command-processes');

test('stop terminates the complete detached process group', async (t) => {
  const processes = new CommandProcesses(t);
  const { manager } = setup(t);
  const command = process.platform === 'win32'
    ? CommandProcesses.node("const{spawn}=require('child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},30000)',process.argv[1]],{windowsHide:true});console.log(c.pid);setInterval(()=>{},1000)", [processes.marker])
    : `${JSON.stringify(process.execPath)} -e "const{spawn}=require('child_process');const c=spawn('sleep',['30']);console.log(c.pid);setInterval(()=>{},1000)"`;
  const started = await manager.run({ command, waitSeconds: 0 });
  const output = await manager.output(started.id, process.platform === 'win32' ? 10 : 2);
  const descendant = Number.parseInt(output.output, 10);
  const parent = manager.tasks.get(started.id).pid;
  assert.ok(Number.isInteger(descendant));
  manager.stop(started.id);
  if (process.platform === 'win32') {
    await waitFor(() => manager.tasks.get(started.id).endedAt);
    processes.finish();
  } else {
    await waitFor(() => !processes.alive(descendant));
    await waitFor(() => !processes.alive(parent));
    await waitFor(() => manager.tasks.get(started.id).endedAt);
  }
  const final = await manager.output(started.id, 1);
  assert.equal(final.status, 'stopped');
});
