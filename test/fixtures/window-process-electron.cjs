'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const net = require('node:net');
const { app, utilityProcess } = require('electron');

const setupFile = process.argv[2];
const { root, backend = 'window-process-backend.cjs' } = JSON.parse(fs.readFileSync(setupFile, 'utf8'));
for (const [name, directory] of Object.entries({
  home: path.join(root, 'home'), userData: path.join(root, 'electron-data'), sessionData: path.join(root, 'electron-session'),
})) {
  fs.mkdirSync(directory, { recursive: true });
  app.setPath(name, directory);
}
console.log('[utility-paths] ' + JSON.stringify({
  home: app.getPath('home'), userData: app.getPath('userData'), sessionData: app.getPath('sessionData'),
}));
app.dock?.hide();
app.whenReady().then(() => {
  const child = utilityProcess.fork(path.join(__dirname, backend), [setupFile], {
    cwd: root, env: process.env, stdio: 'pipe', serviceName: 'window-process-test-backend',
  });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  const connection = net.connect({ host: '127.0.0.1', port: Number(process.argv[3]) });
  child.on('message', value => connection.write(JSON.stringify(value) + '\n'));
  child.once('exit', code => app.exit(code));
  const input = readline.createInterface({ input: connection });
  input.on('line', line => child.postMessage(JSON.parse(line)));
  connection.once('close', () => child.kill());
  connection.once('error', error => { console.error(error); child.kill(); });
});
