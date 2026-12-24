import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { FITTED, fittedSize, isOnImage, panBy, pinch, rebaseView, toggleZoom, zoomAt, type Point, type Size, type View } from '../lib/zoom';
import { AuthedImage } from './Media';

/**
 * Touch and pen taps are recognised here: browsers do not reliably send
 * dblclick for them, and a single tap at the fitted size closes the view once
 * this time has passed with no second press.
 */
const DOUBLE_TAP_MS = 300;
/** Distance a pointer may move and still count as a tap. */
const TAP_SLOP = 10;
/** A click or dblclick this soon after a touch or pen release comes from it, and was handled on release. */
const TOUCH_CLICK_MS = 1000;

interface Pinch {
  start: View;
  distance: number;
  from: Point;
}

/**
 * A protected photo that can be zoomed (pinch, double tap or double click,
 * wheel) and panned when zoomed. `onDismiss` is called on a single tap at the
 * fitted size:
 * - touch or pen: anywhere, once it is clear the tap is not the first of a double tap;
 * - mouse: on the background around the photo only, at once. A click on the
 *   photo never closes, so the browser's own dblclick, with the platform's
 *   double-click time whatever it is, always reaches the photo.
 */
export function ZoomableImage({ path, natural, onDismiss }: { path: string; natural: Size | null; onDismiss: () => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>(FITTED);
  const viewRef = useRef(view);
  viewRef.current = view;
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  const pointers = useRef(new Map<number, Point>());
  const pinchRef = useRef<Pinch | null>(null);
  const downAt = useRef<Point | null>(null);
  // The current gesture is not a tap: it moved, or a second finger came.
  const moved = useRef(false);
  // The current touch press started soon enough after a tap to make a double tap.
  const secondTap = useRef(false);
  const lastTap = useRef<{ time: number; at: Point } | null>(null);
  const lastTouchUp = useRef(-Infinity);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  useEffect(() => cancelClose, []);

  // The geometry the current view was last computed against.
  const lastGeometry = useRef<{ box: Size; image: Size }>({ box: { width: 0, height: 0 }, image: { width: 0, height: 0 } });

  function geometry(): { box: Size; image: Size; origin: Point } {
    const rect = boxRef.current?.getBoundingClientRect();
    const box = { width: rect?.width ?? 0, height: rect?.height ?? 0 };
    const image = fittedSize(box, natural);
    lastGeometry.current = { box, image };
    return { box, image, origin: { x: rect?.left ?? 0, y: rect?.top ?? 0 } };
  }

  function local(e: { clientX: number; clientY: number }, origin: Point): Point {
    return { x: e.clientX - origin.x, y: e.clientY - origin.y };
  }

  function update(next: View) {
    viewRef.current = next;
    setView(next);
  }

  function toggleAt(e: { clientX: number; clientY: number }) {
    cancelClose();
    const { box, image, origin } = geometry();
    update(toggleZoom(viewRef.current, local(e, origin), box, image));
  }

  function twoPointers(): [Point, Point] | null {
    const [a, b] = [...pointers.current.values()];
    return a && b ? [a, b] : null;
  }

  function startPinch() {
    const pair = twoPointers();
    if (!pair) return;
    const [a, b] = pair;
    pinchRef.current = {
      start: viewRef.current,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      from: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const { origin } = geometry();
    // Whatever this press turns out to be, a pending close waits for it.
    cancelClose();
    pointers.current.set(e.pointerId, local(e, origin));
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone (or not a real one): there is nothing to capture.
    }
    if (pointers.current.size === 1) {
      const now = Date.now();
      const at = { x: e.clientX, y: e.clientY };
      const last = lastTap.current;
      downAt.current = at;
      moved.current = false;
      secondTap.current =
        e.pointerType !== 'mouse' && !!last && now - last.time < DOUBLE_TAP_MS && Math.hypot(at.x - last.at.x, at.y - last.at.y) < TAP_SLOP * 3;
    } else if (pointers.current.size === 2) {
      moved.current = true;
      secondTap.current = false;
      startPinch();
    }
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const previous = pointers.current.get(e.pointerId);
    if (!previous) return;
    const { box, image, origin } = geometry();
    const point = local(e, origin);
    pointers.current.set(e.pointerId, point);

    const pair = twoPointers();
    if (pair && pinchRef.current) {
      const [a, b] = pair;
      const p = pinchRef.current;
      const to = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      update(pinch(p.start, Math.hypot(a.x - b.x, a.y - b.y) / p.distance, p.from, to, box, image));
      return;
    }
    if (downAt.current && Math.hypot(e.clientX - downAt.current.x, e.clientY - downAt.current.y) > TAP_SLOP) {
      moved.current = true;
    }
    if (moved.current && viewRef.current.scale > 1) {
      update(panBy(viewRef.current, point.x - previous.x, point.y - previous.y, box, image));
    }
  }

  function onPointerEnd(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pointers.current.size === 1) {
      // One finger left after a pinch: it pans from where it is.
      pinchRef.current = null;
      return;
    }
    if (pointers.current.size > 1) {
      startPinch();
      return;
    }
    pinchRef.current = null;
    // A mouse press is settled by the click and dblclick that follow it.
    if (e.pointerType === 'mouse') return;
    const now = Date.now();
    lastTouchUp.current = now;
    if (e.type !== 'pointerup' || moved.current) {
      lastTap.current = null;
      return;
    }
    if (secondTap.current) {
      lastTap.current = null;
      secondTap.current = false;
      toggleAt(e);
      return;
    }
    lastTap.current = { time: now, at: { x: e.clientX, y: e.clientY } };
    if (viewRef.current.scale > 1) return;
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      if (viewRef.current.scale <= 1 && pointers.current.size === 0) dismissRef.current();
    }, DOUBLE_TAP_MS);
  }

  const fromTouch = () => Date.now() - lastTouchUp.current < TOUCH_CLICK_MS;

  // Mouse clicks, and clicks with no pointer before them (keyboard, assistive technologies).
  function onClick(e: ReactMouseEvent<HTMLDivElement>) {
    e.stopPropagation();
    // A touch tap was handled on release; a drag is no click; the second click of a double click is no single one.
    const dragged = moved.current;
    moved.current = false; // the click ends the gesture
    if (fromTouch() || dragged || e.detail > 1) return;
    const { box, image, origin } = geometry();
    if (viewRef.current.scale <= 1 && !isOnImage(viewRef.current, local(e, origin), box, image)) dismissRef.current();
  }

  function onDoubleClick(e: ReactMouseEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (!fromTouch()) toggleAt(e);
  }

  // A rotation or a window resize changes the fitted image: the view is
  // rebased on it at once, and a pinch in progress restarts from there.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onResize = () => {
      const before = lastGeometry.current;
      const after = geometry();
      if (before.box.width === after.box.width && before.box.height === after.box.height) return;
      update(rebaseView(viewRef.current, before, after));
      if (pinchRef.current) startPinch();
    };
    onResize();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    const observer = new ResizeObserver(onResize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [natural?.width, natural?.height]);

  // React's wheel listeners are passive: the page zoom of a trackpad pinch can only be prevented natively.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      cancelClose();
      const { box, image, origin } = geometry();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const factor = Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.002));
      update(zoomAt(viewRef.current, viewRef.current.scale * factor, local(e, origin), box, image));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // geometry reads `natural` through the closure: re-bind when it changes.
  }, [natural?.width, natural?.height]);

  return (
    <div
      ref={boxRef}
      className={`zoomable ${view.scale > 1 ? 'is-zoomed' : ''}`}
      data-scale={view.scale}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
    >
      <div
        className="zoomable-content"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transformOrigin: '0 0' }}
      >
        <AuthedImage path={path} />
      </div>
    </div>
  );
}
