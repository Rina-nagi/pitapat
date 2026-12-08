const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const appPiWindow = require('./pi-window-http-fixture.cjs');

const pointerSkill = fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', 'skills', 'mousecrew-compact-work', 'SKILL.md'), 'utf8')
  .replace(/^---\n[\s\S]*?\n---\n/, '').trim();

const rowsFor = marker => [
  { content: `冰箱旁边有一只青瓷海豚。每次做好冰茶，就把铜铃拨到左边。${marker('ENTRY-CELADON')}`,
    quote: marker('RECORD'), triggers: ['青瓷海豚', '冰茶铜铃'], aliases: ['冰箱小海豚', '拨铜铃'] },
  { content: `还约好把棉布地图收在桦木匣里。下次出门前对照地图找路。${marker('ENTRY-MAP')}`,
    quote: marker('RECORD'), triggers: ['棉布地图', '桦木匣'], aliases: ['布地图', '桦木盒'] },
];

async function runRotation(t, mode) {
  const sandboxProfile = process.platform === 'darwin' ? process.env.PI_ENTRIES_FIXTURE_SANDBOX : undefined;
  if (process.platform === 'darwin' && !sandboxProfile) return t.skip('set PI_ENTRIES_FIXTURE_SANDBOX to the approved Mac network sandbox profile');
  return appPiWindow(t, window => window.rotateFromPrewrite(), { prewrite: {
    mode, sandboxProfile,
    reply(user, marker) {
      if (!user.includes('App 的提醒')) return undefined;
      if (user.includes('这一份不是交接，是记忆条目')) return '```json\n' + JSON.stringify(rowsFor(marker)) + '\n```';
      if (user.includes(pointerSkill)) {
        return `工作进度\n\n## 正在做\n${marker('POINTER')}\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无`;
      }
      if (user.includes('写成你自己记得的事')) return marker('OPENING');
      return undefined;
    },
    async verify({ opening, dirs, readMemory, waitFor, marker }) {
      const entries = path.join(dirs.handoff, 'entries');
      const top = fs.readdirSync(dirs.handoff).filter(name => name.endsWith('.md'));
      assert.equal(top.length, 1);
      assert.deepEqual(fs.readdirSync(entries), top);
      const original = fs.readFileSync(path.join(entries, top[0]), 'utf8');
      const rows = rowsFor(marker);
      for (const row of rows) {
        assert.ok(original.includes(row.content));
        assert.ok(!opening.includes(row.content));
        for (const key of [...row.triggers, ...row.aliases]) assert.ok(!opening.includes(key));
      }
      assert.ok(!opening.includes(marker('ENTRY-CELADON')) && !opening.includes(marker('ENTRY-MAP')));
      assert.ok(!opening.includes(entries));
      assert.ok(opening.includes(marker('OPENING')));
      if (mode === 'work-companion') {
        const pointer = fs.readFileSync(path.join(dirs.handoff, 'work', top[0]), 'utf8');
        assert.ok(pointer.includes(marker('POINTER')));
        assert.ok(!pointer.includes(marker('ENTRY-CELADON')) && !pointer.includes(marker('ENTRY-MAP')));
      }
      const library = await waitFor(async () => {
        const result = await readMemory();
        return result.entries.length >= 2 && result;
      }, 'two rows in the workspace memory read API');
      assert.deepEqual(library.entries.map(row => row.content).sort(), rows.map(row => row.content).sort());
      for (const row of library.entries) {
        assert.equal(row.source, 'hand');
        assert.equal(row.status, 'current');
      }
      const evidence = process.env.PI_ENTRIES_FIXTURE_EVIDENCE;
      if (evidence) {
        fs.writeFileSync(path.join(evidence, `${mode}-entries.md`), original, { flag: 'wx' });
        fs.writeFileSync(path.join(evidence, `${mode}-opening.txt`), opening, { flag: 'wx' });
        fs.writeFileSync(path.join(evidence, `${mode}-memory.json`), JSON.stringify(library, null, 2), { flag: 'wx' });
      }
    },
  } });
}

module.exports = { runRotation };
