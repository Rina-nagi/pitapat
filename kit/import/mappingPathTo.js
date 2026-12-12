const mappingNode = require('./mappingNode');

module.exports = function mappingPathTo(mapping, end) {
  const path = [];
  const seen = new Set();
  for (let id = end; mappingNode(mapping, id) && !seen.has(id); id = mapping[id].parent) {
    seen.add(id);
    path.push(mapping[id]);
  }
  return path.reverse();
};
