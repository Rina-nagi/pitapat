const fs = require('node:fs');
const path = require('node:path');

function writeCommandDiagnostic(name, data) {
  if (process.env.CHECK_RESULT_DIR) {
    const directory = path.join(process.env.CHECK_RESULT_DIR, 'command-diagnostics');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, name + '.json'), JSON.stringify(data, null, 2));
  }
  return data;
}

module.exports = writeCommandDiagnostic;
