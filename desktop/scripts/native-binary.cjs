const fs = require('node:fs');

function nativeBinary(file) {
  const fd = fs.openSync(file, 'r');
  function read(offset, length) {
    const bytes = Buffer.alloc(length);
    if (fs.readSync(fd, bytes, 0, length, offset) !== length) throw new Error(`Truncated native header: ${file}`);
    return bytes;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 4) return null;
    const magic = read(0, 4).toString('hex');
    if (magic === '7f454c46') {
      const header = read(0, 20);
      const machine = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
      return { platform: 'linux', arches: [({ 3: 'ia32', 40: 'arm', 62: 'x64', 183: 'arm64' })[machine] || `machine-${machine}`] };
    }
    if (magic.startsWith('4d5a')) {
      if (size < 0x40) return null;
      const offset = read(0x3c, 4).readUInt32LE();
      if (offset > size - 4 || read(offset, 4).toString('hex') !== '50450000') return null;
      const pe = read(offset, 6);
      const machine = pe.readUInt16LE(4);
      return { platform: 'win32', arches: [({ 332: 'ia32', 34404: 'x64', 43620: 'arm64' })[machine] || `machine-${machine}`] };
    }
    return machBinary(magic, read, size);
  } finally {
    fs.closeSync(fd);
  }
}

function machBinary(magic, read, size) {
  const formats = {
    cefaedfe: ['readUInt32LE', 0], cffaedfe: ['readUInt32LE', 0],
    feedface: ['readUInt32BE', 0], feedfacf: ['readUInt32BE', 0],
    cafebabe: ['readUInt32BE', 20], bebafeca: ['readUInt32LE', 20],
    cafebabf: ['readUInt32BE', 32], bfbafeca: ['readUInt32LE', 32],
  };
  const format = formats[magic];
  if (!format) return null;
  const [integer, stride] = format;
  const arch = cpu => ({ 7: 'ia32', 12: 'arm', 16777223: 'x64', 16777228: 'arm64' })[cpu] || `cpu-${cpu}`;
  if (!stride) return { platform: 'darwin', arches: [arch(read(4, 4)[integer]())] };
  if (size < 8) return null;
  const count = read(4, 4)[integer]();
  const tableEnd = 8 + count * stride;
  if (!count || tableEnd > size) return null;
  const offsetInteger = stride === 32 ? integer.replace('UInt32', 'BigUInt64') : integer;
  const arches = [];
  for (let index = 0; index < count; index++) {
    const record = read(8 + index * stride, stride);
    const cpu = record[integer]();
    const offset = Number(record[offsetInteger](8));
    const length = Number(record[offsetInteger](stride === 32 ? 16 : 12));
    if (offset < tableEnd || length < 8 || offset > size - length) return null;
    const sliceMagic = read(offset, 8);
    const sliceFormat = formats[sliceMagic.toString('hex', 0, 4)];
    if (sliceMagic.toString() !== '!<arch>\n' && (!sliceFormat || sliceFormat[1] || sliceMagic[sliceFormat[0]](4) !== cpu)) return null;
    arches.push(arch(cpu));
  }
  return { platform: 'darwin', arches };
}

module.exports = nativeBinary;
