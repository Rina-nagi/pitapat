'use strict';

const test = require('node:test');
const nativeCancellation = require('./acp-workspace-hooks-live-native-cancel-case.cjs');

test('AgentManager真入口：原生桥脚本abort收忽略TERM孙子、取消不记账，新桥不受旧记号影响', t => nativeCancellation(t, 'abort'));
