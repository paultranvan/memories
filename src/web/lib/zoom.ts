/**
 * Arithmetic of the zoomable full-screen photo. The image is fitted
 * (`object-fit: contain`) in a box of `box` size, then the box content is
 * moved by `transform: translate(x, y) scale(scale)` with its origin at the
 * top left corner. Every point is in pixels from the box's top left corner.
 */

export interface View {
  scale: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export const MIN_SCALE = 1;
export const MAX_SCALE = 5;
export const DOUBLE_TAP_SCALE = 2.5;
export const FITTED: View = { scale: 1, x: 0, y: 0 };

/** Size of an image of `natural` size fitted in `box`; the whole box when the size is unknown. */
export function fittedSize(box: Size, natural: Size | null | undefined): Size {
  if (!natural || natural.width <= 0 || natural.height <= 0) return box;
  const ratio = Math.min(box.width / natural.width, box.height / natural.height);
  return { width: natural.width * ratio, height: natural.height * ratio };
}

export function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

/**
 * Keeps the image on screen: along an axis where the zoomed image is smaller
 * than the box it is centred, otherwise its edges cannot come inside the box.
 */
export function clampView(view: View, box: Size, image: Size): View {
  const scale = clampScale(view.scale);
  const axis = (offset: number, boxLength: number, imageLength: number) => {
    const start = (boxLength - imageLength) / 2; // image edge before transform
    if (imageLength * scale <= boxLength) return (boxLength / 2) * (1 - scale);
    const min = boxLength - (start + imageLength) * scale;
    const max = -start * scale;
    return Math.min(max, Math.max(min, offset)) + 0; // no -0 in the transform
  };
  return {
    scale,
    x: axis(view.x, box.width, image.width),
    y: axis(view.y, box.height, image.height),
  };
}

/** Changes the scale while the image point under `at` stays under it. */
export function zoomAt(view: View, scale: number, at: Point, box: Size, image: Size): View {
  const next = clampScale(scale);
  const ratio = next / view.scale;
  return clampView({ scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, box, image);
}

/**
 * During a pinch: the image point that was under `from` (with view `start`)
 * comes under `to`, at `start.scale * factor`.
 */
export function pinch(start: View, factor: number, from: Point, to: Point, box: Size, image: Size): View {
  const scale = clampScale(start.scale * factor);
  const contentX = (from.x - start.x) / start.scale;
  const contentY = (from.y - start.y) / start.scale;
  return clampView({ scale, x: to.x - contentX * scale, y: to.y - contentY * scale }, box, image);
}

export function panBy(view: View, dx: number, dy: number, box: Size, image: Size): View {
  return clampView({ ...view, x: view.x + dx, y: view.y + dy }, box, image);
}

/** Double tap: the fitted view when zoomed, otherwise a zoom centred on the tapped point. */
export function toggleZoom(view: View, at: Point, box: Size, image: Size): View {
  if (view.scale > MIN_SCALE) return FITTED;
  const zoomed = zoomAt(view, DOUBLE_TAP_SCALE, at, box, image);
  // Bring the tapped point to the centre of the box, as far as the edges allow.
  return clampView({ ...zoomed, x: zoomed.x + box.width / 2 - at.x, y: zoomed.y + box.height / 2 - at.y }, box, image);
}

/** Whether a point of the box falls on the image as it is shown (fitted, then transformed). */
export function isOnImage(view: View, at: Point, box: Size, image: Size): boolean {
  const left = view.x + ((box.width - image.width) / 2) * view.scale;
  const top = view.y + ((box.height - image.height) / 2) * view.scale;
  return at.x >= left && at.x <= left + image.width * view.scale && at.y >= top && at.y <= top + image.height * view.scale;
}

/**
 * After the box was resized (rotation, window resize), the fitted image has a
 * new size: keeps the same zoom and the same image point at the centre of the
 * box, within the new bounds.
 */
export function rebaseView(view: View, before: { box: Size; image: Size }, after: { box: Size; image: Size }): View {
  if (before.image.width <= 0 || before.image.height <= 0) return clampView(view, after.box, after.image);
  const axis = (offset: number, boxBefore: number, imageBefore: number, boxAfter: number, imageAfter: number) => {
    const fraction = (boxBefore / 2 - (offset + ((boxBefore - imageBefore) / 2) * view.scale)) / (imageBefore * view.scale);
    return boxAfter / 2 - fraction * imageAfter * view.scale - ((boxAfter - imageAfter) / 2) * view.scale;
  };
  return clampView(
    {
      scale: view.scale,
      x: axis(view.x, before.box.width, before.image.width, after.box.width, after.image.width),
      y: axis(view.y, before.box.height, before.image.height, after.box.height, after.image.height),
    },
    after.box,
    after.image,
  );
}
