'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test } = require('./routes-helpers.cjs');
const { adoptionCrash } = require('./mouse-copy-adoption-fixture.cjs');
test.after(() => mock.timers.reset());

test('接管真杀B进程：换会话前中断，重发按旧快照换完两窗', t => adoptionCrash(t, 0));
