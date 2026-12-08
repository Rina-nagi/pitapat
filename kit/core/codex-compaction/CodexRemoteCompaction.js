const KIND = 'mousecrew-codex-compaction/v1';
const RETAINED_TOKEN_BUDGET = 64_000;
const BYTES_PER_TOKEN = 4;
const SUMMARY_PREFIX = 'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

function tokenCount(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / BYTES_PER_TOKEN);
}

function truncateMiddle(text, tokens) {
  const byteBudget = tokens * BYTES_PER_TOKEN;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= byteBudget) return text;

  const characters = Array.from(text);
  const marker = '…truncated…';
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const contentBudget = Math.max(0, byteBudget - markerBytes);
  if (contentBudget === 0) {
    let used = 0;
    let prefix = '';
    for (const character of characters) {
      const bytes = Buffer.byteLength(character, 'utf8');
      if (used + bytes > byteBudget) break;
      used += bytes;
      prefix += character;
    }
    return prefix;
  }
  const leftBudget = Math.floor(contentBudget / 2);
  const rightBudget = contentBudget - leftBudget;
  let leftBytes = 0;
  let leftEnd = 0;
  while (leftEnd < characters.length) {
    const bytes = Buffer.byteLength(characters[leftEnd], 'utf8');
    if (leftBytes + bytes > leftBudget) break;
    leftBytes += bytes;
    leftEnd += 1;
  }
  let rightBytes = 0;
  let rightStart = characters.length;
  while (rightStart > leftEnd) {
    const bytes = Buffer.byteLength(characters[rightStart - 1], 'utf8');
    if (rightBytes + bytes > rightBudget) break;
    rightBytes += bytes;
    rightStart -= 1;
  }
  return `${characters.slice(0, leftEnd).join('')}${marker}${characters.slice(rightStart).join('')}`;
}

function textContent(item) {
  if (!item || item.role !== 'user') return [];
  const content = typeof item.content === 'string'
    ? [{ type: 'text', text: item.content }]
    : item.content;
  if (!Array.isArray(content)) return [];
  return content.filter(block => (
    block && (block.type === 'text' || block.type === 'input_text')
      && typeof block.text === 'string' && block.text.length > 0
  ));
}

function retainedUser(item, tokens) {
  let remaining = tokens;
  const content = [];
  for (const block of textContent(item)) {
    if (remaining === 0) break;
    const cost = Math.max(1, tokenCount(block.text));
    if (cost <= remaining) {
      content.push({ type: 'input_text', text: block.text });
      remaining -= cost;
    } else {
      content.push({ type: 'input_text', text: truncateMiddle(block.text, remaining) });
      remaining = 0;
    }
  }
  return content.length ? { item: { role: 'user', content }, used: tokens - remaining } : null;
}

function errorText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.message === 'string') return value.message;
  return JSON.stringify(value);
}

class CodexRemoteCompaction {
  compactionDetails(item, retainedInput) {
    return { kind: KIND, retainedInput, item };
  }

  retainedInput(input) {
    if (!Array.isArray(input)) return [];
    let remaining = RETAINED_TOKEN_BUDGET;
    const retained = [];
    for (let index = input.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const selected = retainedUser(input[index], remaining);
      if (!selected) continue;
      retained.push(selected.item);
      remaining -= selected.used;
    }
    return retained.reverse();
  }

  readableSummary(retainedInput) {
    const words = (Array.isArray(retainedInput) ? retainedInput : [])
      .map(item => textContent(item).map(block => block.text).join('\n'))
      .filter(Boolean);
    const body = words.length
      ? words.map((text, index) => `用户原话 ${index + 1}：\n${text}`).join('\n\n')
      : '未保留到用户原话。';
    return `此前的对话已压缩在一个只有 Codex 能读取的压缩包中。\n\n${body}`;
  }

  latestPackage(branch) {
    if (!Array.isArray(branch)) return null;
    const latest = [...branch].reverse().find(item => item && item.type === 'compaction');
    if (!latest || !latest.details || latest.details.kind !== KIND) return null;
    const { item, retainedInput } = latest.details;
    if (!item || item.type !== 'compaction' || typeof item.encrypted_content !== 'string'
        || !Array.isArray(retainedInput)) return null;
    return { summary: latest.summary, item, retainedInput };
  }

  withPackage(payload, record) {
    if (!record) return { payload, missingSummary: false };
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.input)) {
      throw new Error('Codex provider payload has no input array');
    }
    const expected = `${SUMMARY_PREFIX}${record.summary}${SUMMARY_SUFFIX}`;
    const matches = payload.input.flatMap((item, index) => (
      textContent(item).some(block => block.text === expected) ? [index] : []
    ));
    if (matches.length !== 1) return { payload, missingSummary: true };
    const index = matches[0];
    return {
      missingSummary: false,
      payload: {
        ...payload,
        input: [
          ...payload.input.slice(0, index),
          ...record.retainedInput,
          record.item,
          ...payload.input.slice(index + 1),
        ],
      },
    };
  }

  packageFromResponse(responseText) {
    if (typeof responseText !== 'string') throw new Error('Codex compaction response body is missing');
    const outputItems = [];
    let completedOutput = [];
    for (const line of responseText.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        throw new Error('Codex compaction response contained invalid JSON');
      }
      if (event.type === 'error') throw new Error(errorText(event.error || event));
      if (event.type === 'response.failed' || event.type === 'response.incomplete') {
        throw new Error(errorText(event.response && (event.response.error || event.response.incomplete_details)));
      }
      if (event.type === 'response.output_item.done') outputItems.push(event.item);
      if (event.type === 'response.completed' && Array.isArray(event.response && event.response.output)) {
        completedOutput = event.response.output;
      }
    }
    const items = outputItems.length ? outputItems : completedOutput;
    const packages = items.filter(item => item && item.type === 'compaction');
    if (packages.length !== 1) {
      throw new Error(`Codex compaction expected exactly one package, got ${packages.length}`);
    }
    const item = packages[0];
    if (typeof item.encrypted_content !== 'string' || item.encrypted_content.length === 0) {
      throw new Error('Codex returned an invalid compaction package');
    }
    return item;
  }
}

module.exports = CodexRemoteCompaction;
