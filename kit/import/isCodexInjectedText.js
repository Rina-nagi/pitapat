const PREFIXES = [
  '# AGENTS.md instructions for ',
  '<environment_context>',
  'Another language model started to solve this problem',
  '<recommended_plugins>',
];

module.exports = function isCodexInjectedText(text) {
  const head = (typeof text === 'string' ? text : '').trimStart();
  return PREFIXES.some((prefix) => head.startsWith(prefix));
};
