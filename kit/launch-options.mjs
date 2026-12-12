// Shared by the renderer and Node. Text is tokenized into argv, never evaluated.
import { ACP_PROVIDERS } from './acp-providers.mjs';
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const PI_EFFORTS = ['off', 'minimal', ...CLAUDE_EFFORTS];
export const EFFORTS = ['', ...PI_EFFORTS];
export const PROVIDER_RUNNERS = Object.freeze({ claude: 'claude', ...Object.fromEntries(Object.keys(ACP_PROVIDERS).map((provider) => [provider, 'acp'])) });
export function providerRunner(provider) { return Object.hasOwn(PROVIDER_RUNNERS, provider) ? PROVIDER_RUNNERS[provider] : 'pi'; }
export function providerUsesPoints(provider) { return Object.hasOwn(ACP_PROVIDERS, provider) && ACP_PROVIDERS[provider].billing === 'points'; }
export function providerWakeItems(provider) { return providerRunner(provider) !== 'acp'; }
export function effortLevels(provider, model) { return Object.hasOwn(ACP_PROVIDERS, provider) ? [...(model?.thinkingLevels || [])] : provider === 'claude' ? CLAUDE_EFFORTS : PI_EFFORTS; }
export function validEffort(effort, runner) { return runner === 'acp' ? effort === '' || typeof effort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(effort) : EFFORTS.includes(effort); }
export function parseExtraArgs(value = '') {
  if (Array.isArray(value)) {
    if (value.some(v => typeof v !== 'string' || v.includes('\0'))) throw new TypeError('Extra arguments must contain strings without NUL characters.');
    return [...value];
  }
  if (typeof value !== 'string' || value.includes('\0')) throw new TypeError('Extra arguments must be text or an array of strings.');
  const args = []; let token = '', quote = '', started = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && quote !== "'") {
      if (++i === value.length) throw new TypeError('Extra arguments end with an unfinished escape.');
      token += value[i]; started = true;
    } else if (quote) {
      if (c === quote) quote = ''; else token += c;
    } else if (c === '"' || c === "'") { quote = c; started = true; }
    else if (/\s/.test(c)) { if (started) { args.push(token); token = ''; started = false; } }
    else { token += c; started = true; }
  }
  if (quote) throw new TypeError('Close the quote in Extra arguments.');
  if (started) args.push(token);
  return args;
}
const managed = new Set([
  '--', '--input-format', '--output-format', '--verbose', '--include-partial-messages',
  '--resume', '-r', '--continue', '-c', '--session', '--session-id', '--session-dir', '--no-session',
  '--fork', '--fork-session', '--permission-mode', '--permission-prompt-tool',
  '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--yolo',
  '--mode', '--print', '-p', '--export', '--help', '-h', '--version', '-v',
  '--mcp-config', '--strict-mcp-config', '--allowedTools', '--disallowedTools', '--tools',
  '--extension', '-e', '--no-extensions', '-ne', '--system-prompt', '--system-prompt-file',
  '--append-system-prompt', '--append-system-prompt-file', '--model', '--provider',
  '--no-context-files', '-nc',
  '--effort', '--thinking', '--cwd', '-C', '--worktree', '-w',
  '--approve', '-a', '--no-approve', '-na', '--tools', '-t', '--no-tools', '-nt',
  '--no-builtin-tools', '-nbt', '--exclude-tools', '-xt', '--settings', '--setting-sources',
  '--tui-mode', '--list-models', '--allowed-tools', '--disallowed-tools',
]);
export function validateExtraArgs(value) {
  const args = parseExtraArgs(value);
  for (const arg of args) {
    const flag = arg.split('=')[0];
    if (managed.has(flag) || /^--(?:mousecrew-|permission|mcp-)/.test(flag)
        || /^-(?:e|r|c|p|C|w).+/.test(flag) && !flag.startsWith('--')) {
      throw new TypeError('Extra arguments include an option managed by the app. Use the launch fields for model, effort and permissions.');
    }
  }
  return args;
}
export function launchOptions(input = {}) {
  const out = {};
  if (input.workDir !== undefined) {
    if (typeof input.workDir !== 'string' || /[\0\r\n]/.test(input.workDir)) throw new TypeError('Working directory must be a path.');
    out.workDir = input.workDir.trim();
    if (out.workDir && !/^(\/|~\/|[A-Za-z]:[\\/])/.test(out.workDir)) throw new TypeError('Use an absolute working directory or ~/path.');
  }
  if (input.permissions !== undefined) {
    if (!['ask', 'never'].includes(input.permissions)) throw new TypeError('Choose a permission mode.');
    out.permissions = input.permissions;
  }
  if (input.model !== undefined) {
    if (typeof input.model !== 'string' || /[\0\r\n]/.test(input.model)) throw new TypeError('Model must be a model ID.');
    out.model = input.model.trim();
  }
  if (input.effort !== undefined) {
    if (!validEffort(input.effort, input.runner || providerRunner(input.provider))) throw new TypeError('Choose a supported effort level.');
    out.effort = input.effort;
  }
  if (input.extraArgs !== undefined) out.extraArgs = validateExtraArgs(input.extraArgs);
  return out;
}
export function quoteArg(value) {
  return /^[\w./:@+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
export function formatArgs(args) { return args.map(quoteArg).join(' '); }
export function launchPreview(input) {
  const options = launchOptions(input);
  const acp = Object.hasOwn(ACP_PROVIDERS, input.provider) ? ACP_PROVIDERS[input.provider] : undefined;
  const args = acp ? [acp.command, ...acp.args] : input.provider === 'claude' ? ['claude'] : ['pi', '--provider', input.provider];
  const model = options.model || (input.provider === 'claude' ? '' : input.selectedModel);
  if (model && (!acp || acp.modelAtSpawn)) args.push('--model', model);
  if (options.effort && (!acp || acp.effortArg)) args.push(acp?.effortArg || (input.provider === 'claude' ? '--effort' : '--thinking'), options.effort);
  if (input.provider === 'claude' && options.permissions === 'never') args.push('--dangerously-skip-permissions');
  if (acp && options.permissions === 'never') args.push(...acp.neverArgs);
  args.push(...(options.extraArgs || []));
  return formatArgs(args);
}
