'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test } = require('./routes-helpers.cjs');
const { adoptionCrash } = require('./mouse-copy-adoption-fixture.cjs');
test.after(() => mock.timers.reset());

test('接管真杀B进程：已换一窗后中断，重发只换剩余窗', t => adoptionCrash(t, 1));
