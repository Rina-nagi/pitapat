const failure = reason => ({ ok: false, message: `没复制上：${reason}` });

export async function copyText(value, clipboard) {
  try {
    if (clipboard === undefined) clipboard = globalThis.navigator?.clipboard;
    if (typeof clipboard?.writeText !== 'function') return failure('这个地址或浏览器不支持写入剪贴板');
    await clipboard.writeText(value);
    return { ok: true, message: '已复制' };
  } catch (error) {
    return failure(error?.name === 'NotAllowedError' ? '浏览器没有允许写入剪贴板' : '剪贴板暂时不可用');
  }
}
