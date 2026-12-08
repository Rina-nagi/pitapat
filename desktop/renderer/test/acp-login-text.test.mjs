import test from 'node:test';
import assert from 'node:assert/strict';
import { ACP_PROVIDERS } from '../../../kit/acp-providers.mjs';
import { acpProviderNames, terminalLoginText, terminalLoginCommand, providerInstallText, providerModelsErrorText, pointsText, acpCredentialText } from '../src/login-text.js';

test('the device backend supplies terminal login verbatim and old backends retain POSIX formatting', () => {
  const command = "& 'C:\\Tools with space\\one''s cli.exe' 'login'";
  assert.equal(terminalLoginCommand({ id: 'kiro', command: '/unused', terminalLoginCommand: command }), command);
  assert.equal(terminalLoginCommand({ id: 'antigravity', command: "/tools/one's cli" }), "'/tools/one'\\''s cli' acp --login");
});

test('the real ACP description preserves the existing terminal login and all point consent words', () => {
  assert.equal(Object.isFrozen(ACP_PROVIDERS.kiro.loginArgs), true);
  assert.deepEqual(ACP_PROVIDERS.kiro.loginArgs, ['login']);
  assert.equal(acpProviderNames().kiro, 'Kiro');
  assert.equal(terminalLoginCommand({ id: 'kiro', command: ACP_PROVIDERS.kiro.command }), 'kiro-cli login');
  assert.deepEqual(terminalLoginText('kiro', '样张电脑'), {
    intro: '在 样张电脑 的终端登录，凭据由 Kiro 自己保存。',
    button: '去终端登录 Kiro', returned: '在终端里完成 Kiro 登录后，回来重新读取。',
  });
  assert.equal(providerInstallText('kiro'), '请先安装 kiro-cli，再继续。');
  assert.equal(providerModelsErrorText('kiro', {}), 'Kiro 型号暂时读不到，请重新读取。');
  assert.equal(acpCredentialText('kiro'), 'Kiro 自己保存的登录');
  assert.deepEqual(pointsText('kiro'), {
    defaultModel: '这个默认模型会消耗 Kiro 账号的点数。',
    consent: '我同意这次使用 Kiro 账号的点数。',
    mainConsent: '允许这个主窗使用 Kiro 账号的点数',
    created: '窗口已经建好，实际使用 Kiro 账号的点数。请明确允许后再继续。',
    fallback: '自动换用 Kiro 会消耗这个账号的点数，不是额外扣钱。',
    fallbackConsent: '我同意自动换用时使用 Kiro 账号的点数。',
  });
});
