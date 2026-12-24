import { useEffect, type RefObject } from 'react';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Makes a full-screen dialog, rendered as a direct child of `<body>`, modal
 * while it is mounted:
 * - the rest of the page is `inert`: it cannot be focused, clicked or
 *   activated from the keyboard, so focusing it cannot scroll it either;
 * - focus moves into the dialog, Tab and Shift+Tab cycle inside it, and it
 *   returns where it was on unmount;
 * - the document cannot scroll, and a wheel or trackpad pinch anywhere over the
 *   dialog, its controls included, neither scrolls nor zooms the page. Touch
 *   gestures are stopped by the dialog's `touch-action: none`.
 * Everything is restored on unmount.
 */
export function useModal(dialog: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    const { documentElement: html, body } = document;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const savedOverflow = [html.style.overflow, body.style.overflow] as const;
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';

    // Siblings already inert (another dialog) stay so on unmount.
    const madeInert = [...body.children].filter((child): child is HTMLElement => child !== el && child instanceof HTMLElement && !child.hasAttribute('inert'));
    for (const child of madeInert) child.setAttribute('inert', '');

    el.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const focusable = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        e.preventDefault();
        el.focus({ preventScroll: true });
        return;
      }
      const active = document.activeElement;
      const inside = active instanceof Node && el.contains(active) && active !== el;
      if (e.shiftKey && (!inside || active === first)) {
        e.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    // On the document, so that focus that somehow left the dialog is brought back too.
    document.addEventListener('keydown', onKeyDown, true);
    // Not passive: React's own wheel listeners are, and could not cancel it.
    const onWheel = (e: WheelEvent) => e.preventDefault();
    el.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      el.removeEventListener('wheel', onWheel);
      for (const child of madeInert) child.removeAttribute('inert');
      html.style.overflow = savedOverflow[0];
      body.style.overflow = savedOverflow[1];
      previousFocus?.focus({ preventScroll: true });
    };
  }, [dialog]);
}
