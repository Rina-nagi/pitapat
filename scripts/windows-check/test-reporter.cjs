const { inspect } = require('node:util');

module.exports = async function* report(source) {
  for await (const event of source) {
    const data = { ...event.data };
    if (data.details?.error) {
      data.details = { ...data.details, error: inspect(data.details.error, { depth: 8, colors: false }) };
    }
    yield JSON.stringify({ type: event.type, data }) + '\n';
  }
};
