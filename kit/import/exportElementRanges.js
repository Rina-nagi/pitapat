const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;

function opensContainer(stack, isArray, containerKey, topKey) {
  if (!isArray) return false;
  if (containerKey === null) return stack.length === 0;
  return stack.length === 1 && !stack[0].isArray && topKey === containerKey;
}

function scanString(bytes, start) {
  let escaped = false;
  for (let index = start + 1; index < bytes.length; index += 1) {
    if (escaped) escaped = false;
    else if (bytes[index] === BACKSLASH) escaped = true;
    else if (bytes[index] === QUOTE) return index;
  }
  return bytes.length;
}

module.exports = function exportElementRanges(bytes, containerKey) {
  const ranges = [];
  const stack = [];
  let lastString = null;
  let topKey = null;
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (byte === QUOTE) {
      const end = scanString(bytes, index);
      if (stack.length === 1) lastString = [index, end + 1];
      index = end;
    } else if (byte === COLON && stack.length === 1 && lastString) {
      topKey = JSON.parse(bytes.subarray(lastString[0], lastString[1]).toString('utf8'));
      lastString = null;
    } else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      if (stack.at(-1)?.isContainer && byte === OPEN_OBJECT) start = index;
      const isArray = byte === OPEN_ARRAY;
      stack.push({ isArray, isContainer: opensContainer(stack, isArray, containerKey, topKey) });
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      stack.pop();
      if (stack.at(-1)?.isContainer && byte === CLOSE_OBJECT) ranges.push({ start, end: index + 1 });
    }
  }
  return ranges;
};
