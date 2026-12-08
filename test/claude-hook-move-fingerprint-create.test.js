'use strict';

require('./clean-caller-env');
const test = require('node:test');
const { fingerprintCase } = require('./fixtures/claude-hook-move.cjs');

test('三文件任一个从缺失变为新建就409且不备份', t => fingerprintCase(t, 'create'));
