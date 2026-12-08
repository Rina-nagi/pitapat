import { formatArgs, providerRunner, providerUsesPoints } from '../../../kit/launch-options.mjs';
import { ACP_PROVIDERS } from '../../../kit/acp-providers.mjs';

function acpName(provider) { return ACP_PROVIDERS[provider]?.name || provider; }
function acpCommand(provider) { return ACP_PROVIDERS[provider]?.command || provider; }

export function acpProviderNames() {
  return Object.fromEntries(Object.entries(ACP_PROVIDERS).map(([id, description]) => [id, description.name]));
}
export function terminalLoginText(provider, deviceName) {
  const name = acpName(provider);
  return {
    intro: `在 ${deviceName} 的终端登录，凭据由 ${name} 自己保存。`,
    button: `去终端登录 ${name}`, returned: `在终端里完成 ${name} 登录后，回来重新读取。`,
  };
}
export function terminalLoginCommand(provider) {
  return provider.terminalLoginCommand ?? formatArgs([provider.command, ...ACP_PROVIDERS[provider.id].loginArgs]);
}
export function providerInstallText(provider) {
  return `请先安装 ${providerRunner(provider) === 'acp' ? acpCommand(provider) : 'Claude Code'}，再继续。`;
}
export function providerModelsErrorText(provider, error) {
  return providerRunner(provider) === 'acp' ? error.message || `${acpName(provider)} 型号暂时读不到，请重新读取。` : '无法读取模型，请重试。';
}
export function acpCredentialText(credential) {
  return providerRunner(credential) === 'acp' ? `${acpName(credential)} 自己保存的登录` : '';
}
export function pointsText(provider) {
  if (!providerUsesPoints(provider)) return {};
  const name = acpName(provider);
  return {
    defaultModel: `这个默认模型会消耗 ${name} 账号的点数。`,
    consent: `我同意这次使用 ${name} 账号的点数。`,
    mainConsent: `允许这个主窗使用 ${name} 账号的点数`,
    created: `窗口已经建好，实际使用 ${name} 账号的点数。请明确允许后再继续。`,
    fallback: `自动换用 ${name} 会消耗这个账号的点数，不是额外扣钱。`,
    fallbackConsent: `我同意自动换用时使用 ${name} 账号的点数。`,
  };
}

// Translate known display text only. IDs, credentials, URLs and unknown provider details stay intact.
const messages = new Map([
  ['Enter Kimi API key', '请输入 Kimi API 密钥'],
  ['Extra arguments must contain strings without NUL characters.', '额外参数必须是字符串，且不能包含空字符。'],
  ['Extra arguments must be text or an array of strings.', '额外参数必须是文本或字符串数组。'],
  ['Extra arguments end with an unfinished escape.', '额外参数末尾的转义符不完整，请补全。'],
  ['Close the quote in Extra arguments.', '请补全额外参数中的引号。'],
  ['Extra arguments include an option managed by the app. Use the launch fields for model, effort and permissions.', '额外参数包含由应用管理的选项，请在模型、推理档位和权限模式中设置。'],
  ['Working directory must be a path.', '工作目录必须是路径。'],
  ['Use an absolute working directory or ~/path.', '请填写绝对路径或以 ~/ 开头的工作目录。'],
  ['Choose a permission mode.', '请选择权限模式。'],
  ['Model must be a model ID.', '请填写有效的模型标识。'],
  ['Choose a supported effort level.', '请选择支持的推理档位。'],
  ['Claude Code is not installed.', '尚未安装 Claude Code。'],
  ['Claude Code is not installed', '尚未安装 Claude Code。'],
  ['Login cancelled.', '登录已取消。'],
  ['Login cancelled', '登录已取消。'],
  ['Paste the authorization code from the browser.', '请粘贴浏览器中的授权码。'],
  ['Select OpenAI Codex login method:', '选择 Codex 登录方式：'],
  ['Browser login (default)', '浏览器登录（默认）'],
  ['Device code login (headless)', '设备验证码登录（无需本地浏览器）'],
  ['A browser window should open. Complete login to finish.', '浏览器即将打开，请在浏览器中完成登录。'],
  ['Complete login in your browser, or paste the authorization code / redirect URL here:', '请在浏览器中完成登录，或在这里粘贴授权码／回调地址：'],
  ['Complete sign-in in your browser. If the callback does not complete, paste the final redirect URL here.', '请在浏览器中完成登录。如果没有自动完成回调，请在这里粘贴最终的回调地址。'],
  ['Complete login in your browser, or paste the final redirect URL here:', '请在浏览器中完成登录，或在这里粘贴最终的回调地址：'],
]);

export const loginCarryOptions = Object.freeze([
  { value: 'handoff', label: '交接开新会话', description: '让旧模型写一份交接，新会话从交接和最近的原话开始。' },
  { value: 'transcribe', label: '继续这个会话', description: '洗成兼容格式带过去接着聊' },
]);

const carryErrors = new Map([
  ['agent_busy', '窗口还在忙，请等这一轮结束后再换模型。'],
  ['transcribe_unreadable', '读不到旧会话，什么都没换。可以改选“交接开新会话”再试。'],
  ['transcribe_size_unknown', '读不到这个型号的对话容量，什么都没换。可以改选“交接开新会话”再试。'],
  ['transcribe_unsupported', '这种模型不支持继续这个会话，什么都没换。可以改选“交接开新会话”再试。'],
]);

export const loginCopy = Object.freeze({
  deviceTitle: '在哪台设备上', deviceStep: '设备',
  windowKind: '窗口类型', mainWindow: '主窗', sideWindow: '副窗',
  openingReading: '正在读取开窗选项…', openingFailed: '读不到开窗选项，请重试。',
  openingMissing: '这个工作区已不在开窗名单里，请重新选择。', openingRetry: '重读开窗选项',
  openingLegacy: '这台后台太旧，不能选主窗副窗',
  topicLabel: '线程主题', topicChoose: '选择已有的线', topicNew: '新建主题', topicExisting: '选择已有线程', topicMode: '主题来源',
  topicFilter: '按主题或项目筛选', topicRequired: '请先选择或填写线程主题。',
  projectLabel: '项目', projectChoose: '不选项目', projectCreate: '新建项目', projectOptional: '不选也行，先放在「未分组」，立项时再挂。',
  recentProject: '已选最近用的项目，可以更换或清掉。', noProject: '未归项目',
  existingSide: '这条线上已经有它的副窗', goToWindow: '去那个窗口',
  resumeFailed: '没能接回这个副窗，请重试。', windowQueued: '排上队了，有空位就开',
  carryHandoffWaiting: '正在请旧模型写交接…', carryHandoffWaitHint: '最长等三分钟，不用重复点更换。',
  carryTranscribeWaiting: '正在整理这段对话…', carryTranscribeWaitHint: '装得下时通常只需几秒；太长时，需要先整理前面一截。',
  devicePrivacy: '登录和钥匙只留在你选的那台设备上，不会抄到别的设备。',
  reading: '正在读…', deviceOffline: '现在连不上，登不了', unsupported: '这台的后台太旧，还不能登录', linkedDevice: '关联的设备不能在这里登录模型，到那台上去登录',
  onlyClaude: '这台只能登 Claude（没找到 pi）', providersFailed: '无法读取服务商，请重试。',
  deviceLost: '那台设备断开了，请重新选择设备。',
  lost: '这次登录在那台设备上找不到了（那台的后台可能重启过），没拿到结果。看一下侧栏有没有新窗口，没有就再登一次。',
  disconnected: '和那台设备的连接断了，登录在那台上还会接着走，连回来以后接上。',
  removed: '那台设备已移走，它上面可能还有一次登录在进行。',
  abandoned: '连接还没恢复，那台设备上可能还有一次登录在进行。',
  conflict: '那台设备上已经有一次登录在进行', cancelOther: '取消那一次',
  linkFailed: '没能打开浏览器，可以点链接再试', expiredPrompt: '这个提示已经过期了',
  cancelled: '登录已取消', cancelFailed: '未能取消登录，请重试。',
  starting: '正在开始登录…', cancelling: '正在取消…', cancelPending: '等连接恢复后取消…',
  failed: '未能完成登录，请重试。', answerFailed: '未能提交，请重试。',
  otherProviders: '别的服务商', filterProviders: '按服务商名字筛选', emptyProviders: '没有匹配的服务商',
  remoteDirectory: '填那台设备上的路径', noPi: '这台设备上没找到 pi，只能登 Claude',
  windowFailed: '登录成功了，但没能建窗口 / 换模型', installed: '已登录',
  notInstalled: '尚未安装 Claude Code', loginToConnect: '登录后连接',
  claudeAccounts: 'Claude 账号', claudeDefaultAccount: '用这台已有的登录', claudeNotLoggedIn: '没登录',
  claudeNewAccount: '用别的账号登录', claudeNewAccountHint: '会打开浏览器登录，单独存一份，不影响这台已有的登录',
  inheritNew: '沿用这台的设置', inheritAgain: '从默认号再拷一次设置',
  openaiAccountNote: 'OpenAI 正式开给第三方应用的登录，用的是你订阅里的额度。',
  openaiQuotaNote: '需要本机安装并登录 Codex，才能显示实时用量。',
  codexLegacyNote: '沿用 Codex 命令行的登录方式（老办法），用量会跟着回话自动显示。',
  modelUnavailable: '模型列表暂时不可用，可以手动填写。',
  keysTitle: '账号和钥匙', keysFootnote: '只列这台已经登着的。钥匙本身不显示，只说是哪种登的。要登一家新的还是走首页的登录。',
  keysManagedFootnote: '列出这台已经登着的和自己加的服务商。钥匙本身不会显示。',
  keysOldBackend: '这台的后台版本旧，升级以后能在这里换钥匙', keysReadFailed: '读不到，请重试。', keysReread: '再读一次',
  keyWindows: count => `${count} 个窗口在用`, keyNoWindows: '没有窗口在用', swapKey: '换钥匙', editProvider: '改设置', deleteProvider: '删除',
  swapTitle: '换钥匙', swapIntro: name => `给 ${name} 换一把钥匙`,
  swapEnvNote: '现在用的是这台环境变量里那把，存下新的以后用填的这把。',
  swapStoreNote: '测通了才换。没测通、或者你中途取消，旧的那把照旧在用。',
  swapDeviceNote: where => `存在${where}上，不会抄到别的设备。`,
  pasteNewKey: '粘贴新的钥匙', testingSuffix: '（最多 20 秒）', oldKeyAlive: '旧的那把还在用。',
  swapRetry: '再填一次', swapStore: '先存着（没测通）· 换上这把，旧的那把就不用了', swapCancel: '不换了 · 旧的那把照旧在用',
  swapDone: '换好了', swapPassed: '这把通了，已经换上。', swapStoredUnchecked: '换上了（没测通）。',
  swapDoneWindows: (where, name, count) => `${where}上用 ${name} 的 ${count} 个窗口，下一句话起就用新的，不用重启、不打断正在说的那句。`,
  swapDoneNoWindows: '现在没有窗口在用它，以后开的窗口用新的。',
  swapNotAllowed: '这一家不能在这里换钥匙', swapDismiss: '取消',
  editProviderTitle: name => `改设置 · ${name}`,
  deleteProviderTitle: name => `删掉 ${name}？`, deleteProviderWarning: '删掉后，这台设备不再保留它的设置或已存钥匙。',
  deleteProviderConfirm: '确认删除', deleteProviderBusy: '正在删除…', deleteProviderFailed: '没能删除这家服务商，请重试。',
  deleteProviderInvalidModels: '这台设备的 pi 配置文件 models.json 读不懂，没改它；修好了再来。',
  deleteProviderMissing: '这一家已经不在了，服务商列表已刷新。',
  deleteProviderBlocked: name => `现在不能删 ${name}`, deleteProviderBlockedIntro: '下面这些窗口正在用它。先给它们换模型，才能删除服务商：',
  deleteProviderSafe: '不会静默断掉窗口，钥匙和设置保持不变。', deleteProviderDismiss: '知道了', deleteProviderChangeBrain: '去换模型',
});
export function providerLoggedIn(provider, authType) {
  if (!provider?.loggedIn) return false;
  if (provider.id !== 'openai') return true;
  return authType === 'oauth' ? provider.credential === 'oauth'
    : authType === 'api_key' && ['key', 'environment'].includes(provider.credential);
}
export function providerAuthText(provider, authType) {
  if (providerUsesPoints(provider.id)) return provider.installed === false ? `尚未安装 ${acpCommand(provider.id)}` : provider.loggedIn ? '已登录 · 扣账号点数' : '尚未登录 · 需到终端登录';
  if (providerRunner(provider.id) === 'acp') return provider.installed === false ? `尚未安装 ${acpCommand(provider.id)}` : provider.loggedIn ? '已登录' : '尚未登录 · 需到终端登录';
  if (provider.installed === false) return loginCopy.notInstalled;
  if (provider.id === 'openai' && !providerLoggedIn(provider, authType)) return loginCopy.loginToConnect;
  if (provider.authSource === 'environment') return `已配置（环境变量 ${provider.authLabel || '—'}）`;
  return provider.loggedIn ? loginCopy.installed : loginCopy.loginToConnect;
}
const cannotLoginTexts = { linked_device: loginCopy.linkedDevice, no_login_capability: loginCopy.unsupported };
export const cannotLoginText = reason => cannotLoginTexts[reason];
export function deviceProviderText(provider) {
  return `${provider.name} 的 key 是从那台的环境里读到的${provider.authLabel ? `（${provider.authLabel}）` : ''}`;
}
export function windowSwitchErrorText(error) {
  return carryErrors.get(error.code) || '没能更换模型，窗口保持原样，请重新读取常用模型后再试。';
}
export function loginErrorText(event) {
  if (event.code === 'window_failed' && carryErrors.has(event.window?.code)) return carryErrors.get(event.window.code);
  if (event.code === 'window_failed') return `${loginCopy.windowFailed}${event.window?.error ? `：${event.window.error}` : ''}${event.window?.code ? `（${event.window.code}）` : ''}${Array.isArray(event.window?.details) && event.window.details.length ? `：${event.window.details.join('；')}` : ''}`;
  if (event.code === 'acp_not_installed') return `尚未安装 ${acpCommand(event.provider)}，请先安装再重新读取登录状态。`;
  if (event.code === 'acp_models_unavailable') return `${acpName(event.provider)} 型号暂时读不到，请重新读取。`;
  if (event.code === 'pi_not_found') return loginCopy.noPi;
  if (event.code === 'claude_not_installed') return loginCopy.notInstalled;
  return loginText(event.message) || loginCopy.failed;
}
export function loginText(value) {
  if (typeof value !== 'string') return '';
  if (messages.has(value)) return messages.get(value);
  // The backend LoginService sends a sanitized error name, never the provider's raw error body.
  if (/^Login failed: [A-Za-z][A-Za-z0-9]*$/.test(value)) return value.replace('Login failed:', '登录失败：');
  return value;
}
