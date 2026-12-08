import { byteSize } from './byteSize.js';

export function fileError(error, size) {
  const messages = {
    permission_denied: '没有权限读这个文件',
    read_failed: '这个文件现在读不了',
    file_changed: '这个文件正在变，稍后再点一次',
    not_image: '这个文件不是可查看的图片。',
    too_large: Number.isFinite(size) ? `图片共 ${byteSize(size)}，超过了 20 MB，这一版看不了` : '图片超过了 20 MB，这一版看不了',
    path_not_found: '文件刚被删除或改名了，回到上一层看看吧。',
    path_changed: '读取时文件被替换了，请再试一次。',
    protected_path: '这个位置受保护，不能查看。',
    outside_root: '这个链接指向允许范围以外，不能查看。',
    location_unavailable: '工位的文件夹不在了，请刷新或回到文件首页。',
    location_not_found: '这个位置已经不存在了，请回到文件首页。',
    invalid_path: '这个路径无法打开，请回到上一层。',
    not_file: '这里已经不是文件了，请回到上一层刷新。',
    not_directory: '这里已经不是文件夹了，请回到上一层刷新。',
  };
  return messages[error?.code] || (error?.status === 401 ? '连接已失效，请刷新后再试。' : error?.status ? '暂时读不了，请刷新后再试。' : '后台没连上，请检查连接后刷新。');
}
export function fileTabError(error, size) {
  const messages = {
    protected_path: '这块地方受保护，这次只显示错误，不会放进最近文件。',
    path_not_found: '文件已经不在了，可能被移动或删除。',
    permission_denied: '没有权限读这个文件。',
    not_file: '这个路径现在不是文件。',
    backend_too_old: '这台后台太旧，读不了工位外面的文件',
  };
  return messages[error?.code] || fileError(error, size);
}
