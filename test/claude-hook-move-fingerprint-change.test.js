'use strict';

require('./clean-caller-env');
const test = require('node:test');
const { fingerprintCase } = require('./fixtures/claude-hook-move.cjs');

test('三文件任一个只改原字节就409且不备份，含清单改而两源不变', t => fingerprintCase(t, 'change'));
