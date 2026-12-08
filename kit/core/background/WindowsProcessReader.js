const { spawn } = require('node:child_process');

class WindowsProcessReader {
  constructor() {
    this.child = null;
    this.queue = [];
    this.active = null;
    this.output = '';
    this.stderr = '';
  }

  read(step) {
    return new Promise(resolve => {
      const request = { step };
      request.resolve = result => resolve({ result, finish: valid => this.complete(request, valid) });
      request.timer = setTimeout(() => {
        if (this.active === request) this.fail(new Error('Windows process-table read timed out'));
        else {
          this.queue = this.queue.filter(item => item !== request);
          request.resolve({ error: new Error('Windows process-table read timed out') });
        }
      }, step.options.timeout);
      this.queue.push(request);
      this.next();
    });
  }

  ref(child, referenced) {
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) {
      if (referenced) handle.ref?.();
      else handle.unref?.();
    }
  }

  next() {
    if (this.active || !this.queue.length) return;
    this.active = this.queue.shift();
    const { executable, args, options } = this.active.step;
    if (!this.child) {
      try {
        const child = spawn(executable, args, { windowsHide: options.windowsHide, stdio: ['pipe', 'pipe', 'pipe'] });
        this.child = child;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', chunk => this.onData(child, chunk));
        child.stderr.on('data', chunk => {
          if (this.child === child) this.stderr = (this.stderr + chunk).slice(-options.maxBuffer);
        });
        child.stdin.on('error', error => { if (this.child === child) this.fail(error); });
        child.on('error', error => { if (this.child === child) this.fail(error); });
        child.on('close', (code, signal) => {
          if (this.child === child) this.fail(new Error(`Windows process-table reader exited: ${code ?? signal}; ${this.stderr}`));
        });
      } catch (error) {
        this.fail(error);
        return;
      }
    }
    this.ref(this.child, true);
    this.child.stdin.write(options.input);
  }

  onData(child, chunk) {
    if (this.child !== child) return;
    this.output += chunk;
    if (!this.active || Buffer.byteLength(this.output) > this.active.step.options.maxBuffer) {
      this.fail(new Error('Windows process-table reader returned unexpected output'));
      return;
    }
    const end = this.output.indexOf('\n');
    if (end < 0) return;
    const stdout = this.output.slice(0, end).replace(/\r$/, '');
    this.output = this.output.slice(end + 1);
    if (this.output) {
      this.fail(new Error('Windows process-table reader returned unexpected output'));
      return;
    }
    const request = this.active;
    clearTimeout(request.timer);
    request.resolve({ status: 0, stdout, stderr: this.stderr });
  }

  complete(request, valid = true) {
    if (this.active !== request) return;
    if (!valid && this.child) {
      const child = this.child;
      this.child = null;
      this.output = '';
      this.stderr = '';
      child.kill();
    }
    this.active = null;
    if (this.child) this.ref(this.child, false);
    this.next();
  }

  fail(error) {
    const child = this.child;
    this.child = null;
    this.output = '';
    this.stderr = '';
    if (child) child.kill();
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.resolve({ error });
    } else {
      this.next();
    }
  }
}

module.exports = WindowsProcessReader;
