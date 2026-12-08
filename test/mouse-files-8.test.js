'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const path = require('node:path');
const MouseBodies = require('../src/lib/mouse-bodies');
const { MOUSE, filesHome } = require('./mouse-bodies-fixture.cjs');

for (const origin of ['local', 'member']) {
  test(`mouse files: registered read queries preserve ${origin} origin ownership after reload`, async t => {
    const h = await filesHome(t, origin);
    const bodies = new MouseBodies({ file: path.join(h.dataDir, 'mouse-bodies.json'), workspaces: () => h.workspaces,
      bindings: () => [], writeBinding: () => assert.fail('只读问法不能写绑定'), say: () => assert.fail('正常登记应可读') });
    assert.equal(bodies.isRegistered(MOUSE), true);
    assert.equal(bodies.isRegistered('not-registered'), false);
    assert.equal(bodies.localOriginMouse('space-m'), origin === 'local' ? MOUSE : null);
    assert.equal(bodies.localOriginMouse(MOUSE), null, '成员上的原身不是本机工作区');
    assert.equal(bodies.localOriginMouse('space-other'), null, '未登记工作区不能冒成原身');
    assert.equal(bodies.localOriginMouse('absent'), null);
  });
}
