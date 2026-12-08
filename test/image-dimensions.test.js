const test = require('node:test');
const assert = require('node:assert');
const { imageDimensions } = require('../src/lib/image-dimensions');

const bytes = value => Buffer.from(value, 'base64');

const PNG = bytes('iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAFElEQVR4nGM8oaHBgASYGFABOh8AM7ABHoy1708AAAAASUVORK5CYII=');
const GIF = bytes('R0lGODdhBQADAIEAAMgoKAAAAAAAAAAAACwAAAAABQADAAAICAABCBxIsGBAADs=');
const WEBP_LOSSY = bytes('UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoFAAMAAsBMJaACdLoAA5gA/uwmX18AU9Uf/OJfyR+gXaAAAAA=');
const WEBP_LOSSLESS = bytes('UklGRh4AAABXRUJQVlA4TBEAAAAvBIAAAAdQlCIXpf+BiOh/AAA=');
const WEBP_EXTENDED = bytes('UklGRloAAABXRUJQVlA4WAoAAAAQAAAABAAAAgAAQUxQSAoAAAABB1DAiAhERP8DVlA4ICoAAACQAQCdASoFAAMAAsBMJaACdLoAA5gA/uwmX18AU9Uf/OJfyR+gXaAAAAA=');
const JPEG_PROGRESSIVE = bytes('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wgARCAADAAUDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAVAQEBAAAAAAAAAAAAAAAAAAADBf/aAAwDAQACEAMQAAABlAU//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABAL/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=');
const JPEG_TURNED = bytes('/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAADAAUDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDLoooriPpj/9k=');

function segment(marker, payload) {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), length, payload]);
}

function littleEndianExif(orientation) {
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
}

const FRAME_5_BY_3 = segment(0xc0, Buffer.from([8, 0, 3, 0, 5, 1, 1, 0x11, 0]));

test('PNG, GIF and the three WebP layouts report their pixel size', () => {
  for (const [type, image] of [
    ['image/png', PNG], ['image/gif', GIF],
    ['image/webp', WEBP_LOSSY], ['image/webp', WEBP_LOSSLESS], ['image/webp', WEBP_EXTENDED],
  ]) assert.deepEqual(imageDimensions(image, type), { width: 5, height: 3 }, type);
});

test('JPEG reports the size the browser draws, swapping width and height for quarter-turn EXIF orientations', () => {
  assert.deepEqual(imageDimensions(JPEG_PROGRESSIVE, 'image/jpeg'), { width: 5, height: 3 });
  assert.deepEqual(imageDimensions(JPEG_TURNED, 'image/jpeg'), { width: 3, height: 5 });
  for (const orientation of [1, 2, 3, 4]) {
    const image = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe1, littleEndianExif(orientation)), FRAME_5_BY_3]);
    assert.deepEqual(imageDimensions(image, 'image/jpeg'), { width: 5, height: 3 }, `orientation ${orientation}`);
  }
  for (const orientation of [5, 6, 7, 8]) {
    const image = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe1, littleEndianExif(orientation)), FRAME_5_BY_3]);
    assert.deepEqual(imageDimensions(image, 'image/jpeg'), { width: 3, height: 5 }, `orientation ${orientation}`);
  }
  const xmp = segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x/>', 'latin1'));
  assert.deepEqual(imageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8]), xmp, FRAME_5_BY_3]), 'image/jpeg'),
    { width: 5, height: 3 });
});

test('unreadable headers give no size instead of a guess or an exception', () => {
  const signatureOnly = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const cases = [
    ['image/png', signatureOnly],
    ['image/png', PNG.subarray(0, 20)],
    ['image/gif', GIF.subarray(0, 8)],
    ['image/gif', Buffer.concat([GIF.subarray(0, 6), Buffer.from([0, 0, 3, 0])])],
    ['image/webp', WEBP_LOSSY.subarray(0, 24)],
    ['image/webp', Buffer.concat([WEBP_LOSSY.subarray(0, 12), Buffer.from('VP8Q'), WEBP_LOSSY.subarray(16)])],
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff])],
    ['image/jpeg', JPEG_TURNED.subarray(0, 60)],
    ['image/jpeg', Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xda, Buffer.alloc(4)), FRAME_5_BY_3])],
    ['image/jpeg', Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0x12, 0x34, 0x00, 0x04]), FRAME_5_BY_3])],
    ['image/jpeg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff]), FRAME_5_BY_3])],
    ['image/jpeg', Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xc0, Buffer.from([8, 0, 0, 0, 5, 1, 1, 0x11, 0]))])],
    ['image/bmp', PNG],
    ['application/octet-stream', PNG],
  ];
  for (const [type, image] of cases) assert.equal(imageDimensions(image, type), null, `${type} ${image.length}`);
});

function patched(image, at, value) {
  const copy = Buffer.from(image);
  copy.set(value, at);
  return copy;
}

test('a cut or mislabelled header gives no size even when the width and height bytes survived', () => {
  const cases = [
    ['image/png', PNG.subarray(0, 24)],
    ['image/png', PNG.subarray(0, 32)],
    ['image/png', patched(PNG, 0, [0x88])],
    ['image/png', patched(PNG, 11, [14])],
    ['image/gif', GIF.subarray(0, 10)],
    ['image/gif', GIF.subarray(0, 12)],
    ['image/gif', patched(GIF, 0, Buffer.from('GIF88a'))],
    ['image/webp', WEBP_LOSSY.subarray(0, 30)],
    ['image/webp', WEBP_LOSSY.subarray(0, WEBP_LOSSY.length - 1)],
    ['image/webp', WEBP_LOSSLESS.subarray(0, 30)],
    ['image/webp', WEBP_EXTENDED.subarray(0, 30)],
    ['image/webp', patched(WEBP_LOSSY, 0, Buffer.from('RIFX'))],
    ['image/webp', patched(WEBP_LOSSY, 8, Buffer.from('WEBQ'))],
    ['image/webp', patched(WEBP_LOSSY, 4, [20, 0, 0, 0])],
    ['image/webp', patched(WEBP_EXTENDED, 16, [9])],
    ['image/webp', patched(WEBP_LOSSLESS, 16, [4])],
    ['image/jpeg', patched(JPEG_PROGRESSIVE, 1, [0xd9])],
    ['image/jpeg', Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xc0, Buffer.from([8, 0, 3, 0, 5, 3, 1, 0x11, 0]))])],
  ];
  for (const [type, image] of cases) assert.equal(imageDimensions(image, type), null, `${type} ${image.length}`);
});

test('a complete header is enough: the pixel data after it is not decoded', () => {
  assert.deepEqual(imageDimensions(PNG.subarray(0, 33), 'image/png'), { width: 5, height: 3 });
  assert.deepEqual(imageDimensions(GIF.subarray(0, 13), 'image/gif'), { width: 5, height: 3 });
  assert.deepEqual(imageDimensions(Buffer.from('GIF89a\x05\x00\x03\x00\x00\x00\x00', 'latin1'), 'image/gif'), { width: 5, height: 3 });
});

test('a broken EXIF block keeps the frame size as stored', () => {
  const exif = littleEndianExif(6);
  exif.writeUInt32LE(0xffffff00, 10);
  const farDirectory = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe1, exif), FRAME_5_BY_3]);
  assert.deepEqual(imageDimensions(farDirectory, 'image/jpeg'), { width: 5, height: 3 });
  const short = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe1, littleEndianExif(6).subarray(0, 20)), FRAME_5_BY_3]);
  assert.deepEqual(imageDimensions(short, 'image/jpeg'), { width: 5, height: 3 });
});
