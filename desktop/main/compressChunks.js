function failure(chunk, totalChunks, category) {
  const error = new Error(
    `会话压缩失败（第 ${chunk} / 共 ${totalChunks} 块）：${category}`,
  );
  error.code = 'compression_failed';
  error.category = category;
  error.chunk = chunk;
  return error;
}

function cancelled() {
  const error = new Error('会话压缩已取消。');
  error.code = 'compression_cancelled';
  return error;
}

function assertChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0
      || chunks.some((chunk) => !Array.isArray(chunk) || chunk.length === 0)) {
    throw new TypeError('chunks must contain non-empty message arrays');
  }
}

async function run({ chunks, buildPrompt, compressChunk, signal, onProgress }) {
  assertChunks(chunks);
  if (typeof buildPrompt !== 'function') throw new TypeError('buildPrompt is required');
  if (typeof compressChunk !== 'function') throw new TypeError('compressChunk is required');
  if (typeof onProgress !== 'function') throw new TypeError('onProgress is required');

  let previousSummary;
  for (let index = 0; index < chunks.length; index += 1) {
    if (signal?.aborted) throw cancelled();
    const chunk = index + 1;
    const totalChunks = chunks.length;
    onProgress({ phase: 'started', chunk, totalChunks });
    try {
      previousSummary = await compressChunk(
        buildPrompt(chunks[index], { previousSummary }),
        { chunk, totalChunks, signal },
      );
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      throw error;
    }
    onProgress({ phase: 'completed', chunk, totalChunks });
  }
  return previousSummary;
}

const compressChunks = { failure, cancelled, assertChunks, run };

module.exports = compressChunks;