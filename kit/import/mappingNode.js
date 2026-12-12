const isObject = require('./isObject');

module.exports = function mappingNode(mapping, id) {
  return typeof id === 'string' && Object.hasOwn(mapping, id) && isObject(mapping[id]) ? mapping[id] : null;
};
