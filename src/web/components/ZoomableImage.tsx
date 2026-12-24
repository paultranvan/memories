import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { FITTED, fittedSize, panBy, pinch, toggleZoom, zoomAt, type Point, type Size, type View } from '../lib/zoom';
import { AuthedImage } from './Media';

/**
 * Time within which a second press makes a double tap (touch, pen) or a double
 * click (mouse), and a single tap waits before closing. Taps are recognised
 * here from pointer events, not from the browser's dblclick, whose timing is
 * the platform's and cannot be read: a double press is never taken for a
 * single one. 500 ms is the usual default double-click time on desktops.
 */
const DOUBLE_PRESS_MS = { touch: 300, mouse: 500 } as const;
/** Distance a pointer may move and still count as a tap. */
const TAP_SLOP = 10;
/** A click or dblclick this soon after a pointer release belongs to that pointer gesture, already handled. */
const POINTER_CLICK_MS = 1000;

const pressWindow = (pointerType: string) => (pointerType === 'mouse' ? DOUBLE_PRESS_MS.mouse : DOUBLE_PRESS_MS.touch);

interface Pinch {
  start: View;
  distance: number;
  from: Point;
}

/**
 * A protected photo that can be zoomed (pinch, double tap, wheel) and panned
 * when zoomed. `onDismiss` is called on a single tap at the fitted size, once
 * it is clear the tap is not the first of a double tap.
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
  // The current press started soon enough after a tap to make a double press.
  const secondPress = useRef(false);
  const lastTap = useRef<{ time: number; at: Point } | null>(null);
  const lastPointerUp = useRef(-Infinity);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  useEffect(() => cancelClose, []);

  function geometry(): { box: Size; image: Size; origin: Point } {
    const rect = boxRef.current?.getBoundingClientRect();
    const box = { width: rect?.width ?? 0, height: rect?.height ?? 0 };
    return { box, image: fittedSize(box, natural), origin: { x: rect?.left ?? 0, y: rect?.top ?? 0 } };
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

  function scheduleClose(delay: number) {
    cancelClose();
    if (viewRef.current.scale > 1) return;
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      if (viewRef.current.scale <= 1 && pointers.current.size === 0) dismissRef.current();
    }, delay);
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
      secondPress.current =
        !!last && now - last.time < pressWindow(e.pointerType) && Math.hypot(at.x - last.at.x, at.y - last.at.y) < TAP_SLOP * 3;
    } else if (pointers.current.size === 2) {
      moved.current = true;
      secondPress.current = false;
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
    const now = Date.now();
    lastPointerUp.current = now;
    if (e.type !== 'pointerup' || moved.current) {
      lastTap.current = null;
      return;
    }
    if (secondPress.current) {
      lastTap.current = null;
      secondPress.current = false;
      toggleAt(e);
      return;
    }
    lastTap.current = { time: now, at: { x: e.clientX, y: e.clientY } };
    scheduleClose(pressWindow(e.pointerType));
  }

  // Clicks and double clicks with no pointer events before them (assistive
  // technologies, scripts); those of a pointer were handled on release.
  const fromPointer = () => Date.now() - lastPointerUp.current < POINTER_CLICK_MS;

  function onClick(e: ReactMouseEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (!fromPointer()) scheduleClose(DOUBLE_PRESS_MS.touch);
  }

  function onDoubleClick(e: ReactMouseEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (!fromPointer()) toggleAt(e);
  }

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
