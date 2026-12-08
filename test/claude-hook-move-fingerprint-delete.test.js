'use strict';

require('./clean-caller-env');
const test = require('node:test');
const { fingerprintCase } = require('./fixtures/claude-hook-move.cjs');

test('三文件任一个从存在变为删除就409且不备份', t => fingerprintCase(t, 'delete'));
