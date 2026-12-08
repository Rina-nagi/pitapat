const fs = require('node:fs');
const path = require('node:path');

const APP_PI_ENV = Object.freeze({
  entry: 'MOUSECREW_LOGIN_PI_ENTRY',
  cli: 'MOUSECREW_LOGIN_PI_CLI',
  executable: 'MOUSECREW_LOGIN_PI_EXECUTABLE',
  authDir: 'MOUSECREW_LOGIN_PI_AUTH_DIR',
});

function packageDirectory(entry, fsImpl = fs) {
  try {
    let directory = path.dirname(fsImpl.realpathSync(entry));
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        const metadata = JSON.parse(fsImpl.readFileSync(path.join(directory, 'package.json'), 'utf8'));
        if (metadata?.name === '@earendil-works/pi-coding-agent') return directory;
      } catch { /* keep walking */ }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch { /* unavailable */ }
  return null;
}

function executableOnPath(name, envPath, fsImpl = fs, cwd = process.cwd()) {
  if (typeof envPath !== 'string') return null;
  for (const item of envPath.split(path.delimiter)) {
    const directory = path.resolve(cwd, item || '.');
    const candidate = path.join(directory, name);
    try {
      fsImpl.accessSync(candidate, fs.constants.X_OK);
      return fsImpl.realpathSync(candidate);
    } catch { /* try the next PATH item */ }
  }
  return null;
}

function packageDirectoryForCommand(command, envPath, fsImpl = fs, cwd = process.cwd()) {
  if (!Array.isArray(command) || command.length === 0) return null;
  const entries = [];
  let executable;
  if (path.isAbsolute(command[0])) executable = command[0];
  else if (command[0].includes('/') || command[0].includes('\\')) {
    executable = path.resolve(cwd, command[0]);
  } else executable = executableOnPath(command[0], envPath, fsImpl, cwd);
  if (executable) entries.push(executable);
  if (typeof command[1] === 'string' && path.isAbsolute(command[1])) entries.push(command[1]);
  for (const entry of entries) {
    const directory = packageDirectory(entry, fsImpl);
    if (directory) return directory;
  }
  return null;
}

function piWindowStartup(located) {
  if (!located?.appContext) return null;
  return {
    command: [located.executable, located.cli],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      PI_CODING_AGENT_DIR: located.authDir,
    },
  };
}

class PiPackage {
  constructor({ appContext = false, env = process.env, fsImpl = fs, cwd = process.cwd() } = {}) {
    this.appContext = appContext;
    this.env = env;
    this.fs = fsImpl;
    this.cwd = cwd;
  }

  _metadata(directory) {
    try {
      const metadata = JSON.parse(this.fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
      if (metadata?.name !== '@earendil-works/pi-coding-agent'
          || typeof metadata.version !== 'string' || !metadata.version) return null;
      return metadata;
    } catch {
      return null;
    }
  }

  _appPackage() {
    const entry = this.env[APP_PI_ENV.entry];
    const cli = this.env[APP_PI_ENV.cli];
    const executable = this.env[APP_PI_ENV.executable];
    const authDir = this.env[APP_PI_ENV.authDir];
    if (![entry, cli, executable, authDir].every(value => typeof value === 'string' && path.isAbsolute(value))) {
      return null;
    }
    const directory = packageDirectory(entry, this.fs);
    const metadata = directory && this._metadata(directory);
    if (!metadata || !this.fs.existsSync(entry) || !this.fs.existsSync(cli)) return null;
    return {
      entry: this.fs.realpathSync(entry),
      cli: path.resolve(cli),
      executable: path.resolve(executable),
      authDir: path.resolve(authDir),
      version: metadata.version,
      appContext: true,
    };
  }

  _standalonePackage() {
    const command = executableOnPath('pi', this.env.PATH, this.fs, this.cwd);
    const directory = command && packageDirectory(command, this.fs);
    const metadata = directory && this._metadata(directory);
    if (!metadata) return null;
    const entry = path.join(directory, 'dist', 'index.js');
    if (!this.fs.existsSync(entry)) return null;
    return {
      entry,
      command,
      version: metadata.version,
      appContext: false,
    };
  }

  locate() {
    return this.appContext ? this._appPackage() : this._standalonePackage();
  }
}

module.exports = {
  APP_PI_ENV, PiPackage, executableOnPath, packageDirectory, packageDirectoryForCommand, piWindowStartup,
};
