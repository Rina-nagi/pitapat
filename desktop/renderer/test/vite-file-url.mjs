import { copyFileSync } from 'node:fs';
import path from 'node:path';

// Vite 的 `?url&no-inline` 给的是原样拷出去那份文件的网址；esbuild 不认这个写法，打包到它就整包失败。
const FILE_URL = /\?url&no-inline$/;
const urlOf = file => './' + path.basename(file.replace(/\?.*$/, ''));

const fileUrl = copyTo => ({ name: 'vite-file-url', setup(builder) {
  builder.onResolve({ filter: FILE_URL }, args => ({ path: path.resolve(args.resolveDir, args.path.replace(/\?.*$/, '')), namespace: 'vite-file-url' }));
  builder.onLoad({ filter: /.*/, namespace: 'vite-file-url' }, args => {
    if (copyTo) copyFileSync(args.path, path.join(copyTo, path.basename(args.path)));
    return { contents: `export default ${JSON.stringify(urlOf(args.path))};`, loader: 'js' };
  });
} });

export const viteFileUrl = fileUrl(null);
export const viteFileUrlCopiedTo = fileUrl;

// buildSync 用不了插件：把这类引用留成外部的，跑的时候 require 替身认出来、还它网址。
export const viteFileUrlExternal = '*?url&no-inline';
export const requireViteFileUrl = next => name => FILE_URL.test(name) ? urlOf(name) : next(name);
