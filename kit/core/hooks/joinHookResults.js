'use strict';

function joinHookResults(results) {
  const joined = (list, key) => [...new Set(list.map(result => result[key]).filter(Boolean))].join('\n');
  const blocked = results.filter(result => result.decision === 'block');
  return { decision: blocked.length ? 'block' : 'allow',
    reason: joined(blocked.length ? blocked : results, 'reason'), context: joined(results, 'context') };
}

module.exports = joinHookResults;
