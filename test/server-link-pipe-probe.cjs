const timer = setInterval(() => {
  process.stdout.write('link fixture stdout probe\n');
  process.stderr.write('link fixture stderr probe\n');
}, 100);
timer.unref();
