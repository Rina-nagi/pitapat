const { Readability } = require('@mozilla/readability');
const { parseHTML } = require('linkedom');
const TurndownService = require('turndown');

module.exports = function documentToMarkdown(html) {
  const { document } = parseHTML(html);
  const article = new Readability(document, { charThreshold: 0 }).parse();
  if (!article || !article.content) throw new Error('No readable page content was found');
  const markdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
    .turndown(article.content)
    .trim();
  if (!markdown) throw new Error('No readable page content was found');
  return { title: article.title || '', markdown };
};
