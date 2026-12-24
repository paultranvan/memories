import { describe, expect, it } from 'vitest';
import { clampView, FITTED, fittedSize, isOnImage, MAX_SCALE, panBy, pinch, toggleZoom, zoomAt } from './zoom';

const box = { width: 400, height: 800 };
// A landscape photo fitted in a portrait screen: 400 x 300, centred (250 px above and below).
const image = fittedSize(box, { width: 2048, height: 1536 });

describe('zoom arithmetic', () => {
  it('fits the image in the box, or takes the whole box when its size is unknown', () => {
    expect(image).toEqual({ width: 400, height: 300 });
    expect(fittedSize(box, null)).toEqual(box);
  });

  it('zooms around a point, which stays under it, within the bounds', () => {
    const view = zoomAt(FITTED, 2, { x: 100, y: 400 }, box, image);
    expect(view.scale).toBe(2);
    // The image point under (100, 400) before is still under it.
    expect((100 - view.x) / view.scale).toBeCloseTo(100);
    expect(zoomAt(FITTED, 50, { x: 0, y: 0 }, box, image).scale).toBe(MAX_SCALE);
    expect(zoomAt(view, 0.1, { x: 0, y: 0 }, box, image)).toEqual(FITTED);
  });

  it('keeps the image edges at the screen edges, and centres an axis where it is smaller than the box', () => {
    // At 2x: 800 x 600, wider than the box, still shorter.
    const far = clampView({ scale: 2, x: 500, y: -5000 }, box, image);
    expect(far.x).toBe(0);
    expect(far.y).toBe(-400); // centred vertically: (800 / 2) * (1 - 2)
    expect(panBy(far, -10000, 0, box, image).x).toBe(-400);
    // At 4x the height (1200) exceeds the box: its top edge can reach the top, not further.
    const tall = clampView({ scale: 4, x: 0, y: 1000 }, box, image);
    expect(tall.y).toBe(-1000); // -250 * 4
    expect(clampView({ scale: 4, x: 0, y: -1e6 }, box, image).y).toBe(800 - 550 * 4);
  });

  it('follows two fingers during a pinch', () => {
    const view = pinch(FITTED, 2, { x: 200, y: 400 }, { x: 200, y: 400 }, box, image);
    expect(view).toEqual({ scale: 2, x: -200, y: -400 });
  });

  it('toggles between the fitted view and a zoom centred on the tapped point', () => {
    const zoomed = toggleZoom(FITTED, { x: 300, y: 400 }, box, image);
    expect(zoomed.scale).toBe(2.5);
    // The tapped point is brought to the centre, as far as the edges allow.
    expect(zoomed.x).toBe(200 - 300 * 2.5);
    expect(toggleZoom(FITTED, { x: 380, y: 400 }, box, image).x).toBe(400 - 400 * 2.5);
    expect(toggleZoom(zoomed, { x: 0, y: 0 }, box, image)).toEqual(FITTED);
  });

  it('tells a point on the image from one on the background around it', () => {
    expect(isOnImage(FITTED, { x: 200, y: 400 }, box, image)).toBe(true);
    expect(isOnImage(FITTED, { x: 200, y: 100 }, box, image)).toBe(false);
    // At 2x, centred vertically, the image spans y 100 to 700.
    const zoomed = clampView({ scale: 2, x: -200, y: 0 }, box, image);
    expect(isOnImage(zoomed, { x: 200, y: 150 }, box, image)).toBe(true);
    expect(isOnImage(zoomed, { x: 200, y: 50 }, box, image)).toBe(false);
  });
});
