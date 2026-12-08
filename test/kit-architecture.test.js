const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isBuiltin } = require('node:module');
const os = require('node:os');
const { sourceFiles, withoutComments, importsOf, relativeTarget, sourceTarget, display } = require('./arch-test-utils');

const kitRoot = path.join(__dirname, '..', 'kit');
const fixtureRoot = path.join(__dirname, 'fixtures', 'kit-architecture');

function inside(candidate, parent) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function coreRuntimeDependencyViolations(root) {
  const core = path.join(root, 'core');
  const webDependencies = new Set(['undici', '@mozilla/readability', 'linkedom', 'turndown']);
  const violations = [];

  for (const file of sourceFiles(core, /\.[cm]?[jt]s$/)) {
    const part = path.relative(core, file).split(path.sep)[0];
    for (const specifier of importsOf(file)) {
      const target = relativeTarget(file, specifier);
      const samePart = target && inside(target, path.join(core, part));
      if (!samePart && !isBuiltin(specifier) && !(part === 'web' && webDependencies.has(specifier))) {
        violations.push(`${display(root, file)} imports forbidden ${specifier}`);
      }
    }
  }
  return violations;
}

function crossCoreViolations(root) {
  const core = path.join(root, 'core');
  const violations = [];
  for (const file of sourceFiles(root).filter((candidate) => inside(candidate, core))) {
    const sourcePart = path.relative(core, file).split(path.sep)[0];
    for (const specifier of importsOf(file)) {
      const target = relativeTarget(file, specifier);
      if (!target || !inside(target, core)) continue;
      const targetPart = path.relative(core, target).split(path.sep)[0];
      if (sourcePart !== targetPart) {
        violations.push(`${display(root, file)} crosses core/${sourcePart} -> core/${targetPart}`);
      }
    }
  }
  return violations;
}

function cycleViolations(root) {
  const files = new Set(sourceFiles(root));
  const graph = new Map([...files].map((file) => [
    file,
    importsOf(file).map((specifier) => sourceTarget(file, specifier, files)).filter(Boolean),
  ]));
  const active = [];
  const activeSet = new Set();
  const visited = new Set();
  const violations = [];

  function visit(file) {
    if (activeSet.has(file)) {
      const start = active.indexOf(file);
      const cycle = [...active.slice(start), file].map((entry) => display(root, entry));
      violations.push(cycle.join(' -> '));
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.push(file);
    activeSet.add(file);
    for (const dependency of graph.get(file)) visit(dependency);
    active.pop();
    activeSet.delete(file);
  }

  for (const file of files) visit(file);
  return violations;
}

function piBoundaryViolations(root) {
  const pi = path.join(root, 'pi');
  const violations = [];
  for (const file of sourceFiles(root).filter((candidate) => !inside(candidate, pi))) {
    for (const specifier of importsOf(file)) {
      const target = relativeTarget(file, specifier);
      if (target && inside(target, pi)) {
        violations.push(`${display(root, file)} imports kit/pi via ${specifier}`);
      }
    }
  }
  return violations;
}

function importBoundaryViolations(root) {
  const importRoot = path.join(root, 'import');
  const violations = [];
  if (!fs.existsSync(importRoot)) return violations;
  for (const file of sourceFiles(importRoot)) {
    for (const specifier of importsOf(file)) {
      const target = relativeTarget(file, specifier);
      if (!specifier.startsWith('node:') && (!target || !inside(target, importRoot))) {
        violations.push(`${display(root, file)} imports forbidden ${specifier}`);
      }
    }
  }
  violations.push(...cycleViolations(importRoot).map((cycle) => `import/${cycle}`));
  return violations;
}

function topLevelParts(source) {
  const parts = [];
  const depths = { '(': 0, '[': 0, '{': 0 };
  const closing = { ')': '(', ']': '[', '}': '{' };
  let quote = null;
  let start = 0;

  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    if (quote) {
      if (current === '\\') index += 1;
      else if (current === quote) quote = null;
      continue;
    }
    if (current === "'" || current === '"' || current === '`') {
      quote = current;
      continue;
    }
    if (Object.hasOwn(depths, current)) depths[current] += 1;
    else if (Object.hasOwn(closing, current)) depths[closing[current]] -= 1;
    else if (current === ',' && Object.values(depths).every((depth) => depth === 0)) {
      parts.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(source.slice(start).trim());
  return parts.filter(Boolean);
}

function balancedBody(source, opening) {
  const pairs = { '{': '}', '[': ']', '(': ')' };
  const open = source[opening];
  const close = pairs[open];
  let depth = 0;
  let quote = null;
  for (let index = opening; index < source.length; index += 1) {
    const current = source[index];
    if (quote) {
      if (current === '\\') index += 1;
      else if (current === quote) quote = null;
      continue;
    }
    if (current === "'" || current === '"' || current === '`') quote = current;
    else if (current === open) depth += 1;
    else if (current === close) {
      depth -= 1;
      if (depth === 0) return source.slice(opening + 1, index);
    }
  }
  return null;
}

function statementBody(source, start) {
  const depths = { '(': 0, '[': 0, '{': 0 };
  const closing = { ')': '(', ']': '[', '}': '{' };
  let quote = null;
  for (let index = start; index < source.length; index += 1) {
    const current = source[index];
    if (quote) {
      if (current === '\\') index += 1;
      else if (current === quote) quote = null;
      continue;
    }
    if (current === "'" || current === '"' || current === '`') quote = current;
    else if (Object.hasOwn(depths, current)) depths[current] += 1;
    else if (Object.hasOwn(closing, current)) depths[closing[current]] -= 1;
    else if (current === ';' && Object.values(depths).every((depth) => depth === 0)) {
      return source.slice(start, index);
    }
  }
  return source.slice(start);
}

function exportedNames(source) {
  const code = withoutComments(source);
  const names = [];
  for (const match of code.matchAll(/\b(?:module\.exports|exports)\.([A-Za-z_$][\w$]*)\s*=/g)) {
    names.push(match[1]);
  }
  for (const match of code.matchAll(/\bmodule\.exports\s*=(?!=)/g)) {
    const valueStart = match.index + match[0].length;
    const firstValue = code.slice(valueStart).search(/\S/);
    const objectStart = firstValue === -1 ? -1 : valueStart + firstValue;
    if (objectStart !== -1 && code[objectStart] === '{') {
      const body = balancedBody(code, objectStart);
      const properties = body === null ? [] : topLevelParts(body);
      if (properties.some((property) => property.startsWith('...'))) names.push('*', '*');
      else if (properties.length > 0) names.push(...properties.map((property) => property.split(/[:(]/, 1)[0].trim()));
      else names.push('module.exports');
    } else {
      names.push('module.exports');
    }
  }
  for (const _match of code.matchAll(/\bexport\s+default\b/g)) names.push('default');
  for (const match of code.matchAll(/\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.push(match[1]);
  }
  for (const match of code.matchAll(/\bexport\s+(?:declare\s+)?(?:const|let|var)\s+/g)) {
    const declarations = topLevelParts(statementBody(code, match.index + match[0].length));
    for (const declaration of declarations) {
      const name = declaration.match(/^([A-Za-z_$][\w$]*)/);
      if (name) names.push(name[1]);
      else names.push('*', '*');
    }
  }
  for (const match of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const item of topLevelParts(match[1])) {
      names.push(item.replace(/^type\s+/, '').split(/\s+as\s+/)[1] || item.replace(/^type\s+/, '').split(/\s+as\s+/)[0]);
    }
  }
  if (/\bexport\s*\*/.test(code)) names.push('*', '*');
  return names;
}

function multipleExportViolations(root) {
  const violations = [];
  for (const file of sourceFiles(root)) {
    const names = exportedNames(fs.readFileSync(file, 'utf8'));
    if (names.length > 1) violations.push(`${display(root, file)} exports ${names.join(', ')}`);
  }
  return violations;
}

function assertRule(label, inspect, root) {
  const violations = inspect(root);
  assert.equal(violations.length, 0, `${label}: ${violations.join('; ')}`);
}

function proveFixtureFails(t, label, inspect, fixture, expected) {
  let failure;
  try {
    assertRule(label, inspect, path.join(fixtureRoot, fixture, 'kit'));
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof assert.AssertionError, `${fixture} must make the architecture assertion fail`);
  assert.match(failure.message, expected);
  t.diagnostic(`fixture assertion: ${failure.message.split('\n')[0]}`);
}

test('rule 1: core imports only its own block and built-ins, with locked web dependencies', (t) => {
  assertRule('rule 1', coreRuntimeDependencyViolations, kitRoot);
  proveFixtureFails(t, 'rule 1', coreRuntimeDependencyViolations, 'core-runtime-dependency', /pi-coding-agent/);
});

test('core dependency checks include mjs sources and reject launch modules outside the block', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-core-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const part = path.join(root, 'core', 'compaction');
  fs.mkdirSync(part, { recursive: true });
  fs.writeFileSync(path.join(part, 'entry.mjs'), "import './rule.mjs';\nimport fs from 'node:fs';\n");
  fs.writeFileSync(path.join(part, 'rule.mjs'), 'export default function rule() {}\n');
  assert.deepEqual(coreRuntimeDependencyViolations(root), []);
  fs.appendFileSync(path.join(part, 'entry.mjs'), "import '../../launch-options.mjs';\n");
  assert.deepEqual(coreRuntimeDependencyViolations(root), [
    'core/compaction/entry.mjs imports forbidden ../../launch-options.mjs',
  ]);
});

test('rule 2: one core block does not import another core block', (t) => {
  assertRule('rule 2', crossCoreViolations, kitRoot);
  proveFixtureFails(t, 'rule 2', crossCoreViolations, 'cross-core', /wake -> core\/digest/);
});

test('rule 3: kit dependency graph is acyclic', (t) => {
  assertRule('rule 3', cycleViolations, kitRoot);
  proveFixtureFails(t, 'rule 3', cycleViolations, 'cycle', /a\.js -> core\/wake\/b\.js -> core\/wake\/a\.js/);
});

test('rule 4: only kit/pi may import kit/pi', (t) => {
  assertRule('rule 4', piBoundaryViolations, kitRoot);
  proveFixtureFails(t, 'rule 4', piBoundaryViolations, 'pi-boundary', /workflows\/bad\.js imports kit\/pi/);
});

test('rule 5: one exported binding is allowed; CommonJS objects and ESM declarations with multiple bindings fail', (t) => {
  assertRule('rule 5', multipleExportViolations, kitRoot);
  proveFixtureFails(
    t,
    'rule 5',
    multipleExportViolations,
    'multiple-exports',
    /bad\.js[\s\S]*commonjs-object\.js[\s\S]*esm-parallel\.js/,
  );
});

test('rule 6: the import block stays internal, built-in-only, and acyclic', (t) => {
  assertRule('rule 6', importBoundaryViolations, kitRoot);
  proveFixtureFails(t, 'rule 6', importBoundaryViolations, 'import-boundary', /bad\.js -> shared\.js -> bad\.js/);
});
