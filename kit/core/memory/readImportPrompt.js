'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 给旧小机看的导入提示词：只有这一份文件，界面和接口都读它，⛔ 别处另抄一份。
const readImportPrompt = () => fs.readFileSync(path.join(__dirname, 'import-prompt.txt'), 'utf8').trim();

module.exports = readImportPrompt;