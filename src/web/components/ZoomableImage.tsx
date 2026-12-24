import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { FITTED, fittedSize, panBy, pinch, toggleZoom, zoomAt, type Point, type Size, type View } from '../lib/zoom';
import { AuthedImage } from './Media';

/** Time within which a second tap makes a double tap, and a single tap waits before closing. */
const DOUBLE_TAP_MS = 300;
/** Distance a pointer may move and still count as a tap. */
const TAP_SLOP = 10;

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
  // Set when the current gesture is not a tap (moved, pinched, second tap): the click that follows is ignored.
  const suppressClick = useRef(false);
  const lastTap = useRef<{ time: number; at: Point } | null>(null);
  const lastTouchDoubleTap = useRef(0);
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

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const { origin } = geometry();
    if (pointers.current.size === 0) suppressClick.current = false;
    pointers.current.set(e.pointerId, local(e, origin));
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (pointers.current.size === 1) {
      downAt.current = { x: e.clientX, y: e.clientY };
    } else if (pointers.current.size === 2) {
      suppressClick.current = true;
      cancelClose();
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
      suppressClick.current = true;
    }
    if (suppressClick.current && viewRef.current.scale > 1) {
      update(panBy(viewRef.current, point.x - previous.x, point.y - previous.y, box, image));
    }
  }

  function onPointerEnd(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pointers.current.size === 1) {
      // One finger left after a pinch: it pans from where it is, and the gesture is no tap.
      pinchRef.current = null;
      return;
    }
    if (pointers.current.size > 1) {
      startPinch();
      return;
    }
    pinchRef.current = null;
    if (e.type !== 'pointerup' || suppressClick.current || e.pointerType === 'mouse') return;
    // A touch or pen tap: a double tap is recognised here, the browser's dblclick is not relied on.
    const now = Date.now();
    const at = { x: e.clientX, y: e.clientY };
    const last = lastTap.current;
    if (last && now - last.time < DOUBLE_TAP_MS && Math.hypot(at.x - last.at.x, at.y - last.at.y) < TAP_SLOP * 3) {
      lastTap.current = null;
      lastTouchDoubleTap.current = now;
      suppressClick.current = true;
      toggleAt(e);
    } else {
      lastTap.current = { time: now, at };
    }
  }

  function onClick(e: ReactMouseEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (suppressClick.current) return;
    cancelClose();
    if (viewRef.current.scale > 1) return;
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      if (viewRef.current.scale <= 1) dismissRef.current();
    }, DOUBLE_TAP_MS);
  }

  function onDoubleClick(e: ReactMouseEvent<HTMLDivElement>) {
    e.stopPropagation();
    // A browser may also send dblclick after a touch double tap, already handled.
    if (Date.now() - lastTouchDoubleTap.current < DOUBLE_TAP_MS * 2) return;
    toggleAt(e);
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
