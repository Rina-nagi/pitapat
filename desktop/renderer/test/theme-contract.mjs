import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { transformSync } from 'esbuild';
import { parseAst } from 'vite';

const { parse: parseCss } = createRequire(import.meta.resolve('vite'))('postcss');

export const migratedStyles = [
  { file: 'src/delivery-flow.css', mobileEntry: true },
  { file: 'src/session-history.css' },
  { file: 'src/background-tasks.css' },
  { file: 'src/settings-page.css' },
  { file: 'src/mouse-copy.css' },
  { file: 'src/login.css' },
  { file: 'src/import.css' },
  { file: 'src/message-copy.css' },
  { file: 'src/message-selection.css', mobileEntry: true },
  { file: 'src/side-windows.css' },
  { file: 'src/companion-relay.css' },
  { file: 'src/device-sidebar.css' },
  { file: 'src/login-expiry.css' },
  { file: 'src/profile.css' },
  { file: 'src/sidebar-create.css' },
  { file: 'src/project-sidebar.css' },
  { file: 'src/browser.css' },
  { file: 'src/connection-menu.css' },
  { file: 'src/device-page.css' },
  { file: 'src/resident-services.css' },
  { file: 'src/remote-install.css' },
  { file: 'src/phone-page.css' },
  { file: 'src/telegram-pairing.css' },
  { file: 'src/dialog.css' },
  { file: 'src/confirm-dialog.css' },
  { file: 'src/context-menu.css' },
  { file: 'src/button.css' },
  { file: 'src/icon-button.css' },
  { file: 'src/mobile-icon-button.css' },
  { file: 'src/jump-to-latest.css' },
  { file: 'src/older-edge.css' },
  { file: 'src/switch.css' },
  { file: 'src/segmented-control.css' },
  { file: 'src/field.css' },
  { file: 'src/window-settings.css' },
  { file: 'src/handoff-mode-selector.css' },
  { file: 'src/typography.css' },
  { file: 'src/composer.css' },
  { file: 'src/activity-indicator.css' },
  { file: 'src/approval.css' },
  { file: 'src/meeting-approval.css' },
  { file: 'src/conversation.css' },
  { file: 'src/chat-header.css' },
  { file: 'src/terminal-board.css' },
  { file: 'src/terminal.css' },
  { file: 'src/style.css' },
  { file: 'src/live.css' },
  { file: 'src/inspector.css' },
  { file: 'src/side-panel.css' },
  { file: 'mobile/mobile.css', mobileEntry: true },
  { file: 'mobile/mobile-conversation.css', mobileEntry: true },
  { file: 'mobile/mobile-controls.css' },
  { file: 'mobile/mobile-window.css', mobileEntry: true },
  { file: 'mobile/page-transition.css', mobileEntry: true },
  { file: 'mobile/mobile-groups.css', mobileEntry: true },
  { file: 'mobile/mobile-dashboard.css', mobileEntry: true },
  { file: 'src/board.css' },
  { file: 'src/board/private-watch.css' },
  { file: 'src/board/project-management.css' },
  { file: 'src/dashboard.css' },
  { file: 'src/files.css' },
  { file: 'src/document.css' },
  { file: 'src/meeting-room.css' },
  { file: 'src/home-group.css' },
  { file: 'mobile/mobile-files.css', mobileEntry: true },
];

function* cssBlocks(container, inheritedSelectors) {
  for (const block of container.nodes) {
    if (!block.nodes) continue;
    const selectors = block.type === 'rule' ? block.selectors : inheritedSelectors;
    const direct = block.nodes.filter(node => node.type === 'decl');
    if (block.type === 'rule' || direct.length) {
      const atRule = block.type === 'atrule' ? block.name.toLowerCase() : undefined;
      yield { atRule, selectors: selectors ?? [`@${block.name}${block.raws.afterName ?? ''}${block.params}`], direct };
    }
    yield* cssBlocks(block, selectors);
  }
}

function cssPropertyName(property) {
  const decoded = property.replace(/\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|([^\n\f\r]))/gi, (_, hex, character) => {
    if (!hex) return character;
    const codepoint = parseInt(hex, 16);
    return !codepoint || codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff) ? '\ufffd' : String.fromCodePoint(codepoint);
  });
  return decoded.startsWith('--') ? decoded : decoded.toLowerCase();
}

function parsedCssRules(css) {
  return [...cssBlocks(parseCss(css))].map(({ atRule, selectors, direct }) => ({
    atRule,
    selectors,
    body: direct.map(declaration => declaration.toString()).join(';'),
    declarations: direct.map(declaration => ({
      property: cssPropertyName(declaration.prop),
      value: `${declaration.raws.value?.raw ?? declaration.value}${declaration.important ? (declaration.raws.important ?? ' !important') : ''}`.trim(),
      line: declaration.source.start.line,
    })),
  }));
}

export function cssRules(css) {
  return parsedCssRules(css).map(({ selectors, body, declarations }) => ({ selectors, body, declarations }));
}

const spacingProperty = /^(?:(?:row-|column-)?gap|(?:padding|margin)(?:-[a-z-]+)?)$/;
const spacingLiteral = /(?<![\w.#-])([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)(?:%|(?:px|r?em|r?ex|r?ch|r?cap|r?ic|r?lh|(?:[sld]?v)(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|q|in|pc|pt)\b)/gi;
const spacingHint = '请用 Stack / Row / Grid 的 gap，或 var(--space-N)';
const hasSpacingLiteral = value => [...value.matchAll(spacingLiteral)].some(match => Number(match[1]) !== 0);
const fontProperty = /^(?:font|font-size)$/;
const fontHint = '请用字号变量';
const fontOwners = new Set(['不清：装饰大字各自留着', '不清：不归字阶']);
const fontLengths = value => [...value.replace(cssTriviaPattern, ' ').matchAll(spacingLiteral)];
const rendererRoot = new URL('../', import.meta.url);
const readRenderer = file => readFileSync(new URL(file, rendererRoot), 'utf8');

function* filesIn(root, directory, extension) {
  for (const entry of readdirSync(new URL(`${directory}/`, root), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) yield* filesIn(root, file, extension);
    else if (entry.name.toLowerCase().endsWith(extension)) yield file;
  }
}

const sourceFiles = (root, extension) => ['src', 'mobile'].flatMap(directory => [...filesIn(root, directory, extension)]);

const themeFile = 'src/theme.css';
const cssTrivia = String.raw`\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?<![\w-])url\((?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^)'"\\])*\)`;
const cssValueTokens = new RegExp(`${cssTrivia}|${String.raw`(#[\p{L}\p{N}_-]+)|([\p{L}\p{N}_-]+)(\()?|([(),])`}`, 'giu');
const hexColor = /^#([\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})$/i;
const namedColors = new Set(`
  aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
  cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
  darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
  darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
  firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
  hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
  lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid
  mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream
  mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise
  palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown
  salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan
  teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen
`.trim().split(/\s+/));
const vendorPrefix = /^-(?:webkit|moz|ms|o)-/i;

const cssTriviaPattern = new RegExp(cssTrivia, 'gi');

function forChecks(property, value) {
  return {
    property: property.replace(vendorPrefix, ''),
    value: value.replace(cssTriviaPattern, token => token.startsWith('/*') ? ' ' : token).replace(/\s*!\s*important$/i, '').trim(),
  };
}

const checkedCssRules = css => parsedCssRules(css).map(rule => ({
  ...rule,
  declarations: rule.declarations.map(declaration => ({ ...declaration, checked: forChecks(declaration.property, declaration.value) })),
}));
const namedColorProperty = /(?:^|-)color$|^--|^(?:(?:box|text)-shadow|(?:background|mask|list-style)(?:-image)?|outline|column-rule|text-decoration|text-emphasis|text-stroke|fill|stroke|filter|backdrop-filter)$/;
const borderColorShorthand = /^border(?:-(?:top|right|bottom|left|block|inline|(?:block|inline)-(?:start|end)|image(?:-source)?))?$/;
const literalColorFunction = /^(?:rgba?|hsla?|hwb|(?:ok)?(?:lab|lch)|color)$/;
const colorArgumentFunction = /^(?:(?:repeating-)?(?:linear|radial|conic)-gradient|gradient|drop-shadow|color-mix|light-dark|contrast-color)$/;
const fallbackFunction = /^(?:var|env|attr)$/;
const radiusProperty = /^border-(?:(?:top|bottom)-(?:left|right)-|(?:start|end)-(?:start|end)-)?radius$/;
const sizeProperty = /^(?:(?:min|max)-)?(?:width|height)$/;

function registersColor(rule) {
  if (rule.atRule !== 'property') return false;
  const syntax = rule.declarations.findLast(({ checked }) => checked.property === 'syntax')?.checked.value;
  const grammar = /^(['"])([\s\S]*)\1$/.exec(syntax)?.[2];
  return grammar?.split('|').some(type => /^<color>[+#]?$/.test(type.trim())) ?? false;
}

function literalColors(value, namedAtRoot) {
  const frames = [{ color: namedAtRoot }];
  const literals = [];
  for (const [raw, hash, word, opensFunction, punctuation] of value.matchAll(cssValueTokens)) {
    const frame = frames.at(-1);
    const name = word?.toLowerCase();
    if (hash && hexColor.test(hash)) literals.push(hash);
    else if (opensFunction) {
      const fn = name.replace(vendorPrefix, '');
      if (literalColorFunction.test(fn)) literals.push(raw);
      frames.push({ color: colorArgumentFunction.test(fn), colorFallback: frame.color && fallbackFunction.test(fn) });
    } else if (punctuation === '(') frames.push({ color: false });
    else if (punctuation === ')' && frames.length > 1) frames.pop();
    else if (punctuation === ',' && frame.colorFallback) frame.color = true;
    else if (frame.color && namedColors.has(name)) literals.push(word);
  }
  return literals;
}

function normalizedHex(value) {
  const hex = hexColor.exec(value)?.[1].toLowerCase();
  if (!hex) return;
  const expanded = hex.length <= 4 ? [...hex].map(char => char.repeat(2)).join('') : hex;
  return expanded.length === 6 ? `${expanded}ff` : expanded;
}

const pixelsPerUnit = { px: 1, rem: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 4 / 3, pc: 16 };

function normalizedSize(value) {
  const match = /^([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)(px|rem|in|cm|mm|q|pt|pc|%)$/i.exec(value);
  if (!match) return;
  const amount = Number(match[1]), unit = match[2].toLowerCase();
  if (!Number.isFinite(amount) || amount < 0) return;
  return unit === '%' ? `${amount}%` : `${amount * pixelsPerUnit[unit]}px`;
}

function readCssRules(file, read) {
  let css;
  try { css = read(file); } catch { throw Error(`名单读坏：文件不存在 ${file}`); }
  try { return checkedCssRules(css); } catch (error) {
    const location = error.line ? `:${error.line}` : '';
    throw Error(`样式读坏：${file}${location} ${error.reason ?? error.message}`);
  }
}

function themeLiterals(rules) {
  const colors = new Map(), radii = new Map(), fonts = new Map();
  let touchSize;
  for (const rule of rules) for (const { checked: { property, value } } of rule.declarations) {
    if (!property.startsWith('--')) continue;
    const hex = normalizedHex(value);
    if (hex) colors.set(hex, [...(colors.get(hex) ?? []), property]);
    const radius = property.startsWith('--radius-') && normalizedSize(value);
    if (radius) radii.set(radius, [...(radii.get(radius) ?? []), property]);
    if (property === '--control-touch-size') touchSize = normalizedSize(value);
    const font = rule.selectors.includes(':root') && property.startsWith('--font-') && normalizedSize(value);
    if (font) fonts.set(font, [...(fonts.get(font) ?? []), property]);
  }
  return { colors, radii, fonts, touchSize };
}

function readLedger(read, { file, label, columns, isValid, origin }) {
  try {
    const lines = JSON.parse(read(file));
    if (!Array.isArray(lines)) throw Error('须为数组');
    const entries = new Map();
    for (const [index, entry] of lines.entries()) {
      if (!Array.isArray(entry) || entry.length !== columns || entry.some(value => typeof value !== 'string' || !value.trim())) throw Error(`第 ${index + 1} 条格式无效`);
      const [source, selector, property, value] = entry;
      const declaration = `${source} ${selector} ${property}:${value}`;
      if (!/^(?:src|mobile)\/(?:[^/]+\/)*[^/]+\.css$/i.test(source) || !isValid(entry)) throw Error(`第 ${index + 1} 条无效：${declaration}`);
      const key = JSON.stringify([source, selector, property, value]);
      const count = (entries.get(key) ?? 0) + 1;
      if (origin && count > (origin.get(key) ?? 0)) throw Error(`第 ${index + 1} 条超出起点账：${declaration}；旧账只许删不许加`);
      entries.set(key, count);
    }
    return entries;
  } catch (error) { throw Error(`${label}旧账读坏：${file} ${error.message}`); }
}

function isSpacingDebt([, , property, value]) {
  const checked = forChecks(property, value);
  return spacingProperty.test(checked.property) && hasSpacingLiteral(checked.value);
}

function isFontDebt([file, , property, value]) {
  const checked = forChecks(property, value);
  return file !== themeFile && fontProperty.test(checked.property) && fontLengths(checked.value).length > 0;
}

function readStyleLedger(read, kind, isValid, owner) {
  const stem = `test/theme-${kind}-ledger`, label = kind === 'font' ? '字号' : '间距';
  const origin = readLedger(read, { file: `${stem}-origin.json`, label: `${label}起点`, columns: 4, isValid });
  return readLedger(read, { file: `${stem}.json`, label, columns: owner ? 5 : 4, origin, isValid: entry => isValid(entry) && (!owner || owner.has(entry[4])) });
}

function consume(ledger, entry) {
  const key = JSON.stringify(entry), count = ledger.get(key) || 0;
  if (count) ledger.set(key, count - 1);
  return count > 0;
}

function* staleEntries(ledger, kind) {
  for (const [key, count] of ledger) {
    if (!count) continue;
    const [file, selector, property, value] = JSON.parse(key);
    yield `${file} ${selector} ${property}:${value}；CSS 已无这 ${count} 笔，请删${kind}旧账`;
  }
}

const valueHint = tokens => tokens.length ? `；请用 ${tokens.map(token => `var(${token})`).join(' / ')}` : '';

function checkDeclarations(file, rule, fonts, spacing, theme, issues) {
  const selectorList = rule.selectors.join(', ');
  const colorRegistration = registersColor(rule);
  for (const { property: rawProperty, value: rawValue, line, checked: { property, value } } of rule.declarations) {
    const source = `${file}:${line} ${selectorList} ${rawProperty}:${rawValue}`;
    const namedAtRoot = namedColorProperty.test(property) || borderColorShorthand.test(property) || (colorRegistration && property === 'initial-value');
    const literals = file === themeFile ? [] : literalColors(value, namedAtRoot);
    if (literals.length) {
      const tokens = literals.flatMap(color => theme.colors.get(normalizedHex(color)) ?? []);
      issues.push(source + valueHint([...new Set(tokens)]));
    }
    const lengths = file !== themeFile && fontProperty.test(property) ? fontLengths(value) : [];
    if (lengths.length) {
      const tokens = [...new Set(lengths.flatMap(([literal]) => theme.fonts.get(normalizedSize(literal)) ?? []))];
      for (const selector of rule.selectors) {
        if (!consume(fonts, [file, selector, rawProperty, rawValue])) issues.push(`${file}:${line} ${selector} ${rawProperty}:${rawValue}；${fontHint}${valueHint(tokens)}`);
      }
    }
    if (spacingProperty.test(property) && hasSpacingLiteral(value)) {
      for (const selector of rule.selectors) {
        if (!consume(spacing, [file, selector, rawProperty, rawValue])) issues.push(`${file}:${line} ${selector} ${rawProperty}:${rawValue}；${spacingHint}`);
      }
    }
    const radius = radiusProperty.test(property), dimension = sizeProperty.test(property);
    if (file === themeFile || (!radius && !dimension)) continue;
    const size = normalizedSize(value);
    if (!size) continue;
    const tokens = radius ? theme.radii.get(size) : size === theme.touchSize ? ['--control-touch-size'] : undefined;
    if (tokens) issues.push(source + valueHint(tokens));
  }
}

export function checkStyles(entries, read = readRenderer, root = rendererRoot) {
  if (!Array.isArray(entries) || !entries.length) throw Error('名单读坏：名单为空');
  const fonts = readStyleLedger(read, 'font', isFontDebt, fontOwners);
  const spacing = readStyleLedger(read, 'spacing', isSpacingDebt);
  const themeRules = readCssRules(themeFile, read);
  const theme = themeLiterals(themeRules), issues = [];
  const migrated = new Map(entries.map(entry => [entry.file, entry]));
  const files = new Set([...migrated.keys(), ...sourceFiles(root, '.css')]);
  for (const file of files) {
    const rules = file === themeFile ? themeRules : readCssRules(file, read);
    for (const rule of rules) checkDeclarations(file, rule, fonts, spacing, theme, issues);
  }
  return [...issues, ...staleEntries(fonts, '字号'), ...staleEntries(spacing, '间距')];
}

function* expressionResults(node, resolve, seen = new Set()) {
  const binding = node.type === 'Identifier' && resolve?.(node);
  if (binding) {
    if (!seen.has(binding)) yield* expressionResults(binding, resolve, new Set([...seen, binding]));
  } else if (node.type === 'ConditionalExpression') {
    yield* expressionResults(node.consequent, resolve, seen);
    yield* expressionResults(node.alternate, resolve, seen);
  } else if (node.type === 'LogicalExpression') {
    if (node.operator !== '&&') yield* expressionResults(node.left, resolve, seen);
    yield* expressionResults(node.right, resolve, seen);
  } else yield node;
}

function objectFields(node, resolve) {
  return [...expressionResults(node, resolve)].flatMap(result => result.type === 'ObjectExpression' ? result.properties.flatMap(item => {
    if (item.type === 'SpreadElement') return objectFields(item.argument, resolve);
    if (item.type !== 'Property') return [];
    const key = item.key.type === 'Literal' ? item.key.value : !item.computed && item.key.name;
    return typeof key === 'string' ? [[key, item.value]] : [];
  }) : []);
}

function* bindingNames(pattern) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') yield pattern.name;
  else if (pattern.type === 'RestElement') yield* bindingNames(pattern.argument);
  else if (pattern.type === 'AssignmentPattern') yield* bindingNames(pattern.left);
  else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) yield* bindingNames(item);
  else if (pattern.type === 'ObjectPattern') for (const item of pattern.properties) yield* bindingNames(item.type === 'Property' ? item.value : item.argument);
}

function constantBindings(ast) {
  const scopes = new WeakMap();
  function visit(node, scope) {
    if (!node?.type) return;
    const fn = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type);
    if (node.id && ['FunctionDeclaration', 'ClassDeclaration'].includes(node.type)) scope.bindings.set(node.id.name, undefined);
    if (fn || ['Program', 'BlockStatement', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement', 'ClassDeclaration', 'ClassExpression', 'StaticBlock'].includes(node.type)) {
      scope = { parent: scope, bindings: new Map(), varScope: fn || ['Program', 'StaticBlock'].includes(node.type) };
    }
    scopes.set(node, scope);
    if (node.id && (fn || ['ClassDeclaration', 'ClassExpression'].includes(node.type))) scope.bindings.set(node.id.name, undefined);
    const parameters = fn ? node.params : node.type === 'CatchClause' ? [node.param] : [];
    for (const parameter of parameters) for (const name of bindingNames(parameter)) scope.bindings.set(name, undefined);
    if (node.type === 'ImportDeclaration') for (const item of node.specifiers) scope.bindings.set(item.local.name, undefined);
    if (node.type === 'VariableDeclaration') {
      let owner = scope;
      if (node.kind === 'var') while (!owner.varScope) owner = owner.parent;
      for (const declaration of node.declarations) for (const name of bindingNames(declaration.id)) {
        owner.bindings.set(name, node.kind === 'const' && declaration.id.type === 'Identifier' ? declaration.init : undefined);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) visit(child, scope);
      else if (value?.type) visit(value, scope);
    }
  }
  visit(ast);
  return node => {
    for (let scope = scopes.get(node); scope; scope = scope.parent) {
      if (scope.bindings.has(node.name)) return scope.bindings.get(node.name);
    }
  };
}

function* astCalls(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'CallExpression') yield node;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) yield* astCalls(child);
    else if (value?.type) yield* astCalls(value);
  }
}

function numericLiteral(node) {
  if (node.type === 'Literal' && typeof node.value === 'number') return node.value;
  if (node.type !== 'UnaryExpression' || node.argument.type !== 'Literal' || typeof node.argument.value !== 'number') return;
  if (node.operator === '+') return node.argument.value;
  if (node.operator === '-') return -node.argument.value;
}

export function checkJsxSpacing(files = sourceFiles(rendererRoot, '.jsx'), read = readRenderer) {
  const issues = [];
  for (const file of files) {
    const source = read(file);
    if (!/\bstyle\b/.test(source)) continue;
    const { code } = transformSync(source, { loader: 'jsx', jsx: 'automatic', jsxDev: true, sourcefile: file });
    const ast = parseAst(code);
    const runtime = ast.body.find(node => node.type === 'ImportDeclaration' && node.source.value.endsWith('/jsx-dev-runtime') && node.specifiers.some(specifier => specifier.imported?.name === 'jsxDEV'));
    const factory = runtime?.specifiers.find(specifier => specifier.imported?.name === 'jsxDEV').local.name;
    if (!factory) continue;
    const resolve = constantBindings(ast);
    for (const call of astCalls(ast)) {
      if (call.callee.type !== 'Identifier' || call.callee.name !== factory) continue;
      const [tag, props, , , location] = call.arguments;
      const line = objectFields(location).find(([key]) => key === 'lineNumber')?.[1].value;
      for (const [key, style] of objectFields(props, resolve)) if (key === 'style') {
        for (const [property, value] of objectFields(style, resolve)) {
          const cssProperty = property.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`);
          const hint = cssProperty === 'font-size' ? fontHint : spacingProperty.test(cssProperty) ? spacingHint : undefined;
          if (!hint) continue;
          for (const candidate of expressionResults(value, resolve)) {
            const number = numericLiteral(candidate);
            if (number !== undefined && number !== 0) {
              issues.push(`${file}:${line} <${tag.value || tag.name || 'component'}> ${property}:${number}；${hint}`);
            }
          }
        }
      }
    }
  }
  return issues;
}
