import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  IMAGE_VIEWER_MAX_SCALE,
  IMAGE_VIEWER_MIN_SCALE,
  clampImageScale,
  dragImageBy,
  fittedImageView,
  imageFitScale,
  imageViewIsFitted,
  toggledImageView,
  zoomImageAt,
} from '../src/imageViewerGeometry.js';

const dimensions = { viewportWidth: 800, viewportHeight: 600, imageWidth: 1600, imageHeight: 900 };

test('fit never enlarges small images and fits large images inside both axes', () => {
  assert.equal(imageFitScale({ viewportWidth: 800, viewportHeight: 600, imageWidth: 400, imageHeight: 300 }), 1);
  assert.equal(imageFitScale(dimensions), 0.5);
  assert.equal(imageFitScale({ viewportWidth: 800, viewportHeight: 600, imageWidth: 80000, imageHeight: 30000 }), 0.01);
  assert.deepEqual(fittedImageView(dimensions), { scale: 0.5, x: 0, y: 0 });
  assert.equal(imageViewIsFitted({ scale: 0.5, x: 0, y: 0 }, dimensions), true);
});

test('scale range and drag boundaries keep the image in the viewport', () => {
  assert.equal(clampImageScale(0.01), IMAGE_VIEWER_MIN_SCALE);
  assert.equal(clampImageScale(20), IMAGE_VIEWER_MAX_SCALE);
  assert.deepEqual(dragImageBy({ scale: 1, x: 0, y: 0 }, { x: 2000, y: -2000 }, dimensions), { scale: 1, x: 400, y: -150 });
  assert.deepEqual(dragImageBy({ scale: 0.5, x: 0, y: 0 }, { x: 200, y: 200 }, dimensions), { scale: 0.5, x: 0, y: 0 });
});

test('zoom keeps the anchor over the same image point and returns after an inverse step', () => {
  const start = { scale: 0.75, x: 30, y: -20 }, anchor = { x: 470, y: 260 };
  const enlarged = zoomImageAt(start, 1.5, anchor, dimensions);
  const returned = zoomImageAt(enlarged, 0.75, anchor, dimensions);
  assert.equal(returned.scale, start.scale);
  assert.equal(returned.x.toFixed(6), start.x.toFixed(6));
  assert.equal(returned.y.toFixed(6), start.y.toFixed(6));
  const corner = zoomImageAt({ scale: 0.5, x: 0, y: 0 }, 1, { x: 200, y: 200 }, dimensions);
  assert.deepEqual(corner, { scale: 1, x: 200, y: 100 });
});

test('double-click toggle goes fit to original and back to the identical fitted view', () => {
  const start = fittedImageView(dimensions), anchor = { x: 180, y: 220 };
  const original = toggledImageView(start, anchor, dimensions);
  assert.equal(original.scale, 1);
  assert.deepEqual(toggledImageView(original, anchor, dimensions), start);
});

test('viewer renders the shared modal controls and gesture help', () => {
  const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
  const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/ImageViewer.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: name => name === 'react' ? React : require(name) });
  const html = renderToStaticMarkup(React.createElement(module.exports.default, { modal: true, url: 'data:image/png;base64,AA==', name: '设计图.png', onClose() {} }));
  assert.match(html, /image-viewer-dialog/);
  assert.match(html, /缩小图片/);
  assert.match(html, /当前缩放 100%/);
  assert.match(html, /放大图片/);
  assert.match(html, /复位/);
  assert.match(html, /Ctrl\+滚轮或双指捏合缩放/);
});
