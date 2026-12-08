const fs = require('node:fs');
const path = require('node:path');
const { createMapItemsStore, mapTreeWithProgress } = require('./map-items');

const HEADER = '这份是照看板上的地图生成的，手改会被盖掉；改地图跟鼠说或在看板上改。';

function render(items, depth = 0) {
  return items.flatMap(item => [
    `${'  '.repeat(depth)}- ${item.done ? '✅' : '⬜'} ${item.text}`,
    ...render(item.children, depth + 1),
  ]);
}

function backupPath(projectDir, now) {
  const base = path.join(projectDir, 'feature-map-旧版.md');
  if (!fs.existsSync(base)) return base;
  const day = now().toISOString().slice(0, 10);
  let candidate = path.join(projectDir, `feature-map-旧版-${day}.md`);
  for (let n = 2; fs.existsSync(candidate); n += 1) {
    candidate = path.join(projectDir, `feature-map-旧版-${day}-${n}.md`);
  }
  return candidate;
}

function createFeatureMapDocument({ store, registry, documents, isCancelClose, log = () => {}, now = () => new Date() }) {
  const maps = createMapItemsStore({ store, config: registry });
  function generate(folder) {
    try {
      const project = registry.records(false).find(row => row.folder === folder);
      if (!project) return { written: false, reason: 'unbound-project' };
      const tree = mapTreeWithProgress({ store, maps, project: project.id, isCancelClose });
      if (!tree.items.length) return { written: false, reason: 'empty-map' };
      const projectDir = documents.projectDirectory(folder);
      const target = path.join(projectDir, 'feature-map.md');
      const markdown = `${[HEADER, '', ...render(tree.items)].join('\n')}\n`;
      let original = null;
      try {
        const stat = fs.lstatSync(target);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('feature-map.md must be a plain file');
        original = fs.readFileSync(target, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (original === markdown) return { written: false, reason: 'unchanged' };
      let backup = null;
      if (original !== null && !original.startsWith(`${HEADER}\n`)) {
        backup = backupPath(projectDir, now);
        fs.renameSync(target, backup);
      }
      try {
        fs.writeFileSync(target, markdown, 'utf8');
      } catch (error) {
        if (backup) fs.renameSync(backup, target);
        throw error;
      }
      return { written: true, backup };
    } catch (error) {
      log(error, folder);
      return { written: false, error };
    }
  }
  return { generate };
}

module.exports = { createFeatureMapDocument, HEADER };
