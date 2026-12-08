const fs = require('node:fs');
const { createServer } = require('node:net');
const path = require('node:path');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

function probeLoopbackPort(port) {
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy());
    server.once('error', reject);
    server.listen({ host: HOST, port, exclusive: true }, () => {
      const chosen = server.address().port;
      server.close(error => error ? reject(error) : resolve(chosen));
    });
  });
}

async function selectPort(probePort) {
  try {
    await probePort(DEFAULT_PORT);
    return DEFAULT_PORT;
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
  }
  try {
    return await probePort(0);
  } catch (error) {
    throw new Error(`找不到备用的本机端口：${error.message}`, { cause: error });
  }
}

async function ensureStandaloneConfig(dataDir, { probePort = probeLoopbackPort } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configFile = path.join(dataDir, 'config.json');
  try {
    fs.lstatSync(configFile);
    return configFile;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const tokenFile = path.join(dataDir, 'auth.json');
  const config = {
    host: HOST,
    port: await selectPort(probePort),
    tokenFile,
  };
  try {
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return configFile;
}

module.exports = { ensureStandaloneConfig };
