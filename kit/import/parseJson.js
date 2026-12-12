module.exports = function parseJson(text) {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
};
