'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

async function launchUtility(setup, env) {
  const directory = path.resolve(__dirname, '../desktop/node_modules/electron');
  const executable = path.join(directory, 'dist', fs.readFileSync(path.join(directory, 'path.txt'), 'utf8').trim());
  let child;
  let connection;
  const server = net.createServer(socket => {
    connection = socket;
    server.close();
    const input = readline.createInterface({ input: socket });
    input.on('line', line => child.emit('message', JSON.parse(line)));
    socket.on('error', error => child.emit('error', error));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  child = spawn(executable, [path.join(__dirname, 'fixtures/window-process-electron.cjs'), setup, String(server.address().port)], {
    env: { ...env, CFFIXED_USER_HOME: env.HOME }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.send = (value, callback) => connection.write(JSON.stringify(value) + '\n', callback);
  child.once('exit', () => { server.close(); connection?.destroy(); });
  return child;
}

module.exports = launchUtility;
