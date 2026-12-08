'use strict';

const path = require('node:path');
const sqlite = require('node:sqlite');
const DatabaseSync = sqlite.DatabaseSync;
const suffix = { darwin: 'dylib', win32: 'dll', linux: 'so' };
const library = path.join(__dirname, 'fixtures', `sqlite-without-fts5.${process.platform}-${process.arch}.${suffix[process.platform]}`);
let extension = null;

sqlite.DatabaseSync = class extends DatabaseSync {
  constructor(file, options) {
    super(file, { ...options, ...(extension ? { allowExtension: true } : {}) });
    if (extension) {
      this.loadExtension(extension);
      this.enableLoadExtension(false);
    }
  }
};

function activate(file) { extension = file; }

module.exports = { activate, library };
