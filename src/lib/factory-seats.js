const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { createSay } = require('./logbook');
const path = require('node:path');

const DEFAULT_SEATS = [
  ['companion', 'Companion'],
];

const SEAT_CONTENT = path.join(__dirname, '..', '..', 'kit', 'seat');

function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function assertInstallDirectory(workspaceRoot, directory) {
  const root = path.resolve(workspaceRoot);
  const relative = path.relative(root, path.resolve(directory));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`installation directory is outside the default workspace root: ${directory}`);
  }
  // Check the entire writable chain, including the default root itself. Never
  // resolve a user link and then adopt its destination as an App-owned directory.
  // Ancestors above this root (e.g. macOS /var -> /private/var) are not App-owned.
  let current = root;
  const parts = relative ? relative.split(path.sep) : [];
  for (let index = 0; index <= parts.length; index += 1) {
    if (index) current = path.join(current, parts[index - 1]);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error.code === 'ENOENT') return; // The remaining chain does not exist yet.
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`refusing installation through symlink directory: ${current}`);
    if (!stat.isDirectory()) throw new Error(`installation path is not a directory: ${current}`);
  }
}

function prepareSeat(workspaceRoot, workDir, platform, link, contentRoot, warn) {
  // Content installation is best-effort, per file: one failed write must not
  // prevent other skills/workspaces or the App itself from starting.
  function attempt(target, action) {
    try { action(); return true; } catch (error) {
      warn(`${target}: ${error.code || 'ERROR'} ${error.message}`);
      return false;
    }
  }
  function ensureDirectory(directory) {
    assertInstallDirectory(workspaceRoot, directory);
    fs.mkdirSync(directory, { recursive: true });
  }
  function install(target, action) {
    return attempt(target, () => {
      assertInstallDirectory(workspaceRoot, path.dirname(target));
      action();
    });
  }
  if (!attempt(workDir, () => ensureDirectory(workDir))) return;

  // A remembered SYSTEM.md stays deleted or empty if the person leaves it so.
  // Without a record, pre-record installations still receive the template.
  const mousecrewDir = path.join(workDir, '.mousecrew');
  const seedRecord = path.join(mousecrewDir, 'factory-seeded.json');
  function readSeedRecord() {
    let stat;
    try { stat = fs.lstatSync(mousecrewDir); } catch (error) {
      if (error.code === 'ENOENT') return {};
      warn(`${mousecrewDir}: ${error.code || 'ERROR'} ${error.message}`);
      return {};
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      warn(`${mousecrewDir}: not a plain directory, seeding will not be remembered`);
      return {};
    }
    try {
      if (!exists(seedRecord)) return {};
      if (!fs.lstatSync(seedRecord).isFile()) throw new Error('not a plain file');
      const parsed = JSON.parse(fs.readFileSync(seedRecord, 'utf8'));
      const files = parsed && typeof parsed === 'object' ? parsed.seeded : null;
      if (!files || typeof files !== 'object') throw new Error('no seeded files');
      return Object.fromEntries(Object.entries(files).filter(([, at]) => typeof at === 'string'));
    } catch (error) {
      warn(`${seedRecord}: ${error.code || 'ERROR'} ${error.message}`);
      return {};
    }
  }
  function rememberSeed(name) {
    if (seededFiles[name]) return;
    seededFiles[name] = new Date().toISOString();
    install(seedRecord, () => {
      // install() already refused a link anywhere on the way to .mousecrew, the
      // same chain check workspace-docs.js makes when it creates this directory.
      fs.mkdirSync(mousecrewDir, { recursive: true, mode: 0o700 });
      if (exists(seedRecord) && !fs.lstatSync(seedRecord).isFile()) {
        throw new Error('refusing to replace a non-file seeding record');
      }
      const temp = path.join(mousecrewDir, `.factory-seeded.${process.pid}.tmp`);
      fs.writeFileSync(temp, JSON.stringify({ seeded: seededFiles }, null, 2) + '\n', { flag: 'wx' });
      try {
        fs.renameSync(temp, seedRecord);
      } catch (error) {
        try { fs.unlinkSync(temp); } catch { /* absent */ }
        throw error;
      }
    });
  }
  const seededFiles = readSeedRecord();
  const personality = path.join(workDir, 'SYSTEM.md');
  const remembered = Boolean(seededFiles['SYSTEM.md']);
  const seeded = install(personality, () => {
    if (remembered) return;
    const present = exists(personality);
    const stat = present ? fs.lstatSync(personality) : null;
    if (present && (!stat.isFile() || stat.size > 0)) return;
    const template = fs.readFileSync(path.join(contentRoot, 'companion-SYSTEM.md'));
    fs.writeFileSync(personality, template, { flag: present ? 'w' : 'wx' });
  });
  // A person-owned SYSTEM.md (content, or a link) is already theirs, so the
  // seeding counts as done; a failed write keeps it unrecorded and retried.
  if (seeded) rememberSeed('SYSTEM.md');

  const skills = path.join(workDir, '.agents', 'skills');
  attempt(skills, () => ensureDirectory(skills));
  const factorySkills = path.join(contentRoot, 'skills');
  function refreshFactorySkill(sourceDirectory, targetDirectory) {
    for (const entry of fs.readdirSync(sourceDirectory, { withFileTypes: true })) {
      const source = path.join(sourceDirectory, entry.name);
      const target = path.join(targetDirectory, entry.name);
      if (entry.isDirectory()) {
        attempt(source, () => refreshFactorySkill(source, target));
        continue;
      }
      if (!entry.isFile()) continue;
      install(target, () => {
        // Don't follow a user-created alias into a different, user-owned skill.
        if (exists(target) && fs.lstatSync(target).isSymbolicLink()) {
          throw new Error('refusing to overwrite a symlinked App skill file');
        }
        ensureDirectory(targetDirectory);
        fs.writeFileSync(target, fs.readFileSync(source));
        fs.chmodSync(target, fs.statSync(source).mode & 0o777);
      });
    }
  }
  function pruneSkillDirectories(directory) {
    while (directory !== skills) {
      assertInstallDirectory(workspaceRoot, directory);
      if (exists(directory)) {
        if (fs.readdirSync(directory).length) return;
        fs.rmdirSync(directory);
      }
      directory = path.dirname(directory);
    }
  }
  function removeRetiredSkillFile(relative, fingerprints) {
    if (exists(path.join(factorySkills, relative))) return;
    const target = path.join(skills, relative);
    const directory = path.dirname(target);
    assertInstallDirectory(workspaceRoot, directory);
    if (exists(target)) {
      if (!fs.lstatSync(target).isFile()) return;
      const fingerprint = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
      if (!fingerprints.includes(fingerprint)) return;
      fs.unlinkSync(target);
    }
    pruneSkillDirectories(directory);
  }
  attempt(factorySkills, () => {
    for (const entry of fs.readdirSync(factorySkills, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('mousecrew-')) continue;
      const source = path.join(factorySkills, entry.name);
      const skillFile = path.join(source, 'SKILL.md');
      if (!exists(skillFile)) {
        warn(`${skillFile}: missing factory skill entry`);
        continue;
      }
      attempt(source, () => refreshFactorySkill(source, path.join(skills, entry.name)));
    }
    const history = JSON.parse(fs.readFileSync(path.join(contentRoot, 'factory-skill-fingerprints.json'), 'utf8'));
    for (const [relative, fingerprints] of Object.entries(history)) {
      attempt(path.join(skills, relative), () => removeRetiredSkillFile(relative, fingerprints));
    }
  });
  const claude = path.join(workDir, '.claude');
  attempt(claude, () => ensureDirectory(claude));
  const claudeSkills = path.join(claude, 'skills');
  install(claudeSkills, () => {
    if (!exists(claudeSkills)) {
      assertInstallDirectory(workspaceRoot, skills);
      if (platform === 'win32') link(skills, claudeSkills, 'junction');
      else link('../.agents/skills', claudeSkills, 'dir');
    }
  });
}

function migrateRoster(agentsFile) {
  if (!agentsFile || !exists(agentsFile)) return null;
  const source = fs.readFileSync(agentsFile);
  const roster = JSON.parse(source.toString('utf8'));
  if (Array.isArray(roster.workspaces)) return roster;

  const rosterAgents = roster.agents || [];
  const hasMigratableLocalAgent = rosterAgents.some((agent) => {
    const transport = agent.transport || 'local';
    return transport === 'local' && typeof agent.workDir === 'string' && agent.workDir;
  });
  if (!hasMigratableLocalAgent) return roster;

  const workspaces = [];
  const agents = [];
  for (const agent of rosterAgents) {
    const transport = agent.transport || 'local';
    if (transport !== 'local') {
      agents.push(agent);
      continue;
    }
    if (typeof agent.workDir !== 'string' || !agent.workDir) {
      throw new Error(`cannot migrate agent "${agent.id || '(unknown)'}" without workDir`);
    }
    workspaces.push({
      id: agent.id,
      displayName: agent.displayName || agent.id,
      workDir: agent.workDir,
    });
    if (agent.runner !== 'vacant') {
      const window = { ...agent, workspace: agent.id };
      delete window.workDir;
      agents.push(window);
    }
  }

  const backup = `${agentsFile}.pre-workspaces.bak`;
  try { fs.writeFileSync(backup, source, { flag: 'wx' }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const next = { ...roster, workspaces, agents };
  const temp = `${agentsFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(temp, agentsFile);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* absent */ }
    throw error;
  }
  return next;
}

function prepareFactorySeats(workspaceRoot, agentsFile = null, options = {}) {
  const {
    platform = process.platform, link = fs.symlinkSync,
    contentRoot = SEAT_CONTENT, logbook = null,
  } = options;
  const say = createSay({ logbook, kind: 'seats' });
  const warn = options.warn || ((text) => say('warn', text));
  const workspaces = DEFAULT_SEATS.map(([id, displayName]) => {
    const workDir = path.join(workspaceRoot, id);
    prepareSeat(workspaceRoot, workDir, platform, link, contentRoot, warn);
    return { id, displayName, workDir, ...(id === 'companion' ? { companion: true } : {}) };
  });
  migrateRoster(agentsFile);
  const roster = { workspaces, agents: [] };
  if (agentsFile && !exists(agentsFile)) {
    fs.writeFileSync(agentsFile, JSON.stringify(roster, null, 2) + '\n', { flag: 'wx' });
  }
  return roster;
}

module.exports = prepareFactorySeats;
