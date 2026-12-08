export const IMAGE_VIEWER_MIN_SCALE = 0.25;
export const IMAGE_VIEWER_MAX_SCALE = 8;
export const IMAGE_VIEWER_SCALE_STEP = 1.25;

export function clampImageScale(scale, minimum = IMAGE_VIEWER_MIN_SCALE) {
  return Math.min(IMAGE_VIEWER_MAX_SCALE, Math.max(minimum, scale));
}

export function imageFitScale({ viewportWidth, viewportHeight, imageWidth, imageHeight }) {
  if (![viewportWidth, viewportHeight, imageWidth, imageHeight].every(value => Number.isFinite(value) && value > 0)) return 1;
  return Math.min(1, viewportWidth / imageWidth, viewportHeight / imageHeight);
}

export function clampImagePan(view, dimensions) {
  const minimum = Math.min(IMAGE_VIEWER_MIN_SCALE, imageFitScale(dimensions));
  const scale = clampImageScale(view.scale, minimum);
  const horizontal = Math.max(0, (dimensions.imageWidth * scale - dimensions.viewportWidth) / 2);
  const vertical = Math.max(0, (dimensions.imageHeight * scale - dimensions.viewportHeight) / 2);
  return {
    scale,
    x: Math.min(horizontal, Math.max(-horizontal, view.x || 0)),
    y: Math.min(vertical, Math.max(-vertical, view.y || 0)),
  };
}

export function fittedImageView(dimensions) {
  return { scale: imageFitScale(dimensions), x: 0, y: 0 };
}

export function zoomImageAt(view, scale, anchor, dimensions) {
  const minimum = Math.min(IMAGE_VIEWER_MIN_SCALE, imageFitScale(dimensions));
  const nextScale = clampImageScale(scale, minimum);
  const previousScale = clampImageScale(view.scale, minimum);
  const centerX = dimensions.viewportWidth / 2;
  const centerY = dimensions.viewportHeight / 2;
  const imageX = (anchor.x - centerX - view.x) / previousScale;
  const imageY = (anchor.y - centerY - view.y) / previousScale;
  return clampImagePan({
    scale: nextScale,
    x: anchor.x - centerX - imageX * nextScale,
    y: anchor.y - centerY - imageY * nextScale,
  }, dimensions);
}

export function dragImageBy(view, delta, dimensions) {
  return clampImagePan({ ...view, x: view.x + delta.x, y: view.y + delta.y }, dimensions);
}

export function imageViewIsFitted(view, dimensions) {
  return Math.abs(view.scale - imageFitScale(dimensions)) < 0.001 && Math.abs(view.x) < 0.5 && Math.abs(view.y) < 0.5;
}

export function toggledImageView(view, anchor, dimensions) {
  return imageViewIsFitted(view, dimensions) ? zoomImageAt(view, 1, anchor, dimensions) : fittedImageView(dimensions);
}
