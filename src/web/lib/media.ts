import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

// Images and audio are protected by the session, which travels in a header:
// an <img src> cannot send it. Files are fetched once and shown through object
// URLs, kept for the life of the page.
const cache = new Map<string, Promise<string>>();

export function mediaUrl(path: string): Promise<string> {
  let url = cache.get(path);
  if (!url) {
    url = api.blob(path).then((blob) => URL.createObjectURL(blob));
    url.catch(() => cache.delete(path));
    cache.set(path, url);
  }
  return url;
}

export function clearMediaCache(): void {
  for (const url of cache.values()) url.then(URL.revokeObjectURL, () => {});
  cache.clear();
}

/** Object URL of a protected file, or null while it loads (or when `path` is null). */
export function useMediaUrl(path: string | null): { url: string | null; failed: boolean } {
  const [state, setState] = useState<{ path: string | null; url: string | null; failed: boolean }>({
    path,
    url: null,
    failed: false,
  });
  useEffect(() => {
    if (!path) return;
    let alive = true;
    mediaUrl(path).then(
      (url) => alive && setState({ path, url, failed: false }),
      () => alive && setState({ path, url: null, failed: true }),
    );
    return () => {
      alive = false;
    };
  }, [path]);
  return state.path === path ? { url: state.url, failed: state.failed } : { url: null, failed: false };
}

/** True once the element has come near the viewport; stays true afterwards. */
export function useNearViewport<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    if (!('IntersectionObserver' in window)) {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setNear(true);
      },
      { rootMargin: '600px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [near]);
  return [ref, near];
}
