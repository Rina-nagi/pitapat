import React from 'react';

const GIT_BASH = '这台电脑还没装 Git for Windows：用 pi 的小机跑不了命令，小机的出厂工具也用不了。到 git-scm.com/download/win 下载，安装时一路点默认，装完把 App 完全退出再打开。';

const PYTHON_HEAD = {
  missing: '这台还没有 Python 3.9 以上',
  broken: '这台找得到 Python，但它跑不起来',
};

const PYTHON_FIX = {
  win32: '到 python.org/downloads 下载安装，装完把 App 完全退出再打开。',
  darwin: '打开「终端」输入 xcode-select --install 回车，照弹窗装好命令行工具（自带 Python），装完把 App 完全退出再打开。',
  other: '用这台系统的包管理器装 python3，装完重启这台的后台。',
};

export function prerequisiteWarnings(data) {
  if (!data || typeof data !== 'object') return [];
  const lines = [];
  if (data.platform === 'win32' && data.gitBash?.found === false) lines.push(GIT_BASH);
  const python = data.python;
  if (python && ['old', 'broken', 'missing'].includes(python.state)) lines.push(pythonWarning(python, data.platform));
  return lines;
}

function pythonWarning(python, platform) {
  const old = python.state === 'old';
  const head = old
    ? (python.version ? `这台的 Python 是 ${python.version}，要 3.9 以上` : '这台装的 Python 太旧')
    : PYTHON_HEAD[python.state];
  const fix = PYTHON_FIX[platform] || PYTHON_FIX.other;
  return `${head}：小机的出厂工具（排队跑测试、查合同这些）用不了，别的照常用。${fix}`;
}

export default function DevicePrerequisites({ data, className }) {
  const lines = prerequisiteWarnings(data);
  if (!lines.length) return null;
  return <>{lines.map(line => <p key={line} className={className} role="status">{line}</p>)}</>;
}