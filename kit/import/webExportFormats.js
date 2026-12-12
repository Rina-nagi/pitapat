// The first format whose match accepts every conversation wins. DeepSeek exports also carry a
// `mapping` tree, so its narrower match has to run before ChatGPT's.
module.exports = Object.freeze([
  require('./claudeWebExport'),
  require('./deepSeekWebExport'),
  require('./chatGptWebExport'),
  require('./grokWebExport'),
]);
