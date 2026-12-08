const fs = require('node:fs');
const os = require('node:os');

const GIB = 1024 ** 3;
const MEMORY_LOW_BYTES = GIB;

function diskLowBytes(totalBytes) {
  return Math.max(30 * GIB, totalBytes * 0.08);
}

function readDisk(directory, statfs) {
  try {
    const stats = statfs(directory);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    return { freeBytes, totalBytes, low: freeBytes < diskLowBytes(totalBytes) };
  } catch {
    return null;
  }
}

function readMemory(availableMemory, totalMemory) {
  if (typeof availableMemory !== 'function') return null;
  try {
    const availableBytes = availableMemory();
    const totalBytes = totalMemory();
    return { availableBytes, totalBytes, low: availableBytes < MEMORY_LOW_BYTES };
  } catch {
    return null;
  }
}

function readDeviceResources(options = {}) {
  const {
    directory,
    statfs = fs.statfsSync,
    totalMemory = os.totalmem,
  } = options;
  const availableMemory = Object.hasOwn(options, 'availableMemory')
    ? options.availableMemory : process.availableMemory;
  return {
    disk: readDisk(directory, statfs),
    memory: readMemory(availableMemory, totalMemory),
  };
}

module.exports = { readDeviceResources, diskLowBytes };
