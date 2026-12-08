import { memoryError } from './memoryEntryPresentation.js';

export function memoryImportReason(reason, detail) {
  if (reason?.startsWith('similar:')) return '跟已有的一条很像';
  return ({ not_callable: '触发词都太常用，靠触发词叫不出来', similar: '跟已有的一条很像', too_long: '正文太长（超过 2000 字）', duplicate: '一字不差，已经有了', disabled: '世界书里关着的', regex_key: '正则钥匙用不了，丢掉了', empty: '正文是空的', not_object: '这一条要是对象', content_required: '缺少正文或正文为空', invalid_json: '这一行不是完整的 JSON' })[reason] || detail || reason || '';
}

export function memoryImportError(error, format) {
  if (error.status === 413) return '文件太大';
  if (error.status === 422 && error.code === 'unknown_format') return format === 'list' ? error.message : '认不出这份文件的格式';
  return memoryError(error);
}
