import { useEffect, type RefObject } from 'react';

/**
 * While a full-screen dialog is mounted, the page behind does not move: the
 * document cannot scroll (by wheel, touch or keyboard), and a wheel or
 * trackpad pinch anywhere over the dialog, its controls included, neither
 * scrolls nor zooms the page. Touch gestures are stopped by the dialog's
 * `touch-action: none`. Everything is restored on unmount.
 */
export function useScrollLock(dialog: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const { documentElement: html, body } = document;
    const saved = [html.style.overflow, body.style.overflow] as const;
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    const el = dialog.current;
    // Not passive: React's own wheel listeners are, and could not cancel it.
    const onWheel = (e: WheelEvent) => e.preventDefault();
    el?.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      html.style.overflow = saved[0];
      body.style.overflow = saved[1];
      el?.removeEventListener('wheel', onWheel);
    };
  }, [dialog]);
}
