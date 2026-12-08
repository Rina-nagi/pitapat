const OLD_BACKEND = '这台后台太旧，没有这项';

export function boardApiErrorMessage(error, fallback) {
  if (error?.status === 404 && error?.message === 'HTTP 404') return OLD_BACKEND;
  const code = error?.code || error?.message;
  const messages = {
    name_taken: '这个项目名已经被用了，换一个名字。',
    invalid_prefix: '单号前缀要用 2–5 个大写字母。',
    prefix_taken: '这个单号前缀已经被用了，换一个。',
    prefix_unavailable: '暂时找不到可用的前缀，请自己填一个。',
    invalid_repo: '这不是 git 仓库，可以新建一个空项目再说。',
    repo_taken: '这个仓库已经挂在别的项目上了。',
    folder_taken: '这个文档文件夹已经被别的项目用了。',
    project_not_found: '这个项目已经不在名册里了，请刷新。',
    machine_identity_unavailable: '这台电脑的编号读不出来，暂时不能挂仓库。',
  };
  return messages[code] || error?.detail || error?.message || fallback;
}

export function projectSkippedMessage({ source, reason }) {
  const name = { 'claude-code': 'Claude Code', codex: 'Codex', git: 'git', registry: '项目名册', workspace: 'App 工作区' }[source] || source;
  if (source === 'workspace') return '有几个工作区的文件夹读不了，没列进来。';
  if (source === 'codex' && reason === 'too-long') return '';
  if (source === 'git' && reason === 'no-git') return '这台电脑上没找到 git，只能列出 App 工作区的文件夹，认不出哪些是同一个仓库。';
  if (source === 'git' && reason === 'timeout') return '有几个文件夹认仓库超时了，没列进来。';
  if (source === 'registry' && reason === 'machine-unreadable') return '这台电脑的编号读不出来，先不推荐，免得推了已经加过的。';
  if (reason === 'timeout') return `${name}那边读得太慢，这次先列出读到的。`;
  if (reason === 'denied') return `系统没让读${name}的记录（隐私设置里没给权限）。`;
  if (reason === 'unreadable') return `${name}的记录这次没读成（读不了那个文件夹）。不影响别的，过一会儿会再试。`;
  return '';
}
