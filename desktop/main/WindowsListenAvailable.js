const net = require('node:net');

function WindowsListenAvailable(host, port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

module.exports = WindowsListenAvailable;
