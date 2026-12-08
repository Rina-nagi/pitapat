const fs = require('node:fs');
const path = require('node:path');

async function notarizeMac({ file, tools, evidence, phase }) {
  const profile = ['--keychain-profile', 'mousecrew-notary'];
  const started = Date.now();
  function receipt(result) {
    for (const value of [result.stdout, result.stderr]) {
      const begin = value.indexOf('{');
      if (begin < 0) continue;
      try { return JSON.parse(value.slice(begin)); } catch {}
    }
    throw new Error(`${phase}: notarytool did not return a JSON receipt.`);
  }
  let submission;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      submission = receipt(tools.run(`${phase}-submit-${attempt}`, '/usr/bin/xcrun',
        ['notarytool', 'submit', file, ...profile, '--no-s3-acceleration', '--output-format', 'json'], 15 * 60_000));
      break;
    } catch (error) {
      if (error.homeGuard) throw error;
      try { submission = receipt(error); } catch {}
      if (typeof submission?.id === 'string') break;
      if (attempt === 3 || !tools.isTransient(error)) throw error;
      console.log(`NOTARY_SUBMIT_RETRY ${phase} ${attempt + 1}/3 in 60 seconds; no submission id received.`);
      await new Promise(resolve => setTimeout(resolve, 60_000));
    }
  }
  if (typeof submission.id !== 'string') throw new Error(`${phase}: notarytool did not return a submission id.`);
  fs.writeFileSync(path.join(evidence, `${phase}-submission.json`), `${JSON.stringify(submission, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  for (let attempt = 1; attempt <= 3; attempt++) {
    let status;
    try {
      status = receipt(tools.run(`${phase}-wait-${attempt}`, '/usr/bin/xcrun',
        ['notarytool', 'wait', submission.id, ...profile, '--timeout', '15m', '--output-format', 'json'], 16 * 60_000));
    } catch (error) {
      if (error.homeGuard) throw error;
      try { status = receipt(error); } catch {
        if (attempt === 3 || !tools.isTransient(error)) throw error;
        console.log(`NOTARY_RETRY ${phase} id=${submission.id}, wait again in 60 seconds.`);
        await new Promise(resolve => setTimeout(resolve, 60_000));
        continue;
      }
      if (status.status !== 'In Progress' && status.status !== 'Accepted' && status.status !== 'Invalid') throw error;
    }
    fs.writeFileSync(path.join(evidence, `${phase}-wait-${attempt}.json`), `${JSON.stringify(status, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    if (status.status === 'Accepted') {
      await tools.retry(`${phase}-log`, '/usr/bin/xcrun', ['notarytool', 'log', submission.id, ...profile,
        path.join(evidence, `${phase}-apple-log.json`)], 120_000);
      console.log(`NOTARY_ACCEPTED ${phase} id=${submission.id} duration_ms=${Date.now() - started}`);
      return { id: submission.id, durationMs: Date.now() - started };
    }
    if (status.status === 'Invalid') {
      await tools.retry(`${phase}-invalid-log`, '/usr/bin/xcrun', ['notarytool', 'log', submission.id, ...profile,
        path.join(evidence, `${phase}-apple-log.json`)], 120_000);
      throw new Error(`${phase}: Apple rejected submission ${submission.id}; inspect its retained log.`);
    }
    if (status.status !== 'In Progress') throw new Error(`${phase}: unexpected Apple status ${status.status}.`);
    console.log(`NOTARY_WAIT ${phase} id=${submission.id} still In Progress, wait ${attempt}/3.`);
  }
  throw new Error(`${phase}: submission ${submission.id} is still In Progress after 45 minutes; do not resubmit it.`);
}

module.exports = notarizeMac;
