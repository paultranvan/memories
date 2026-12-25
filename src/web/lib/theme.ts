// The look of a notebook. Its pages carry `data-theme` on the root element while
// they are shown; everything else shows in the default paper theme. A theme's
// fonts are loaded the first time it is used, never before, in their Latin
// subset only: the interface is French or English.

import { useLayoutEffect, useSyncExternalStore } from 'react';
import { NOTEBOOK_THEMES, type NotebookSummary, type NotebookTheme } from '../../shared/api';
import { api } from '../api';
import { useI18n, type Translate } from '../i18n';
import { fr, type MessageKey } from '../i18n/fr';
import { parseIsoDate } from './dates';

type ThemeSource = Pick<NotebookSummary, 'id' | 'theme' | 'firstOccurredOn'>;

export interface ActiveTheme {
  theme: NotebookTheme;
  /** Date of the notebook's oldest memory, from which the mission theme counts days. */
  startedOn: string | null;
}

const PAPER: ActiveTheme = { theme: 'paper', startedOn: null };

const FONTS: Record<NotebookTheme, () => Promise<unknown>> = {
  paper: async () => {},
  polaroid: () => import('@fontsource-variable/caveat/wght.css'),
  travel: () => import('@fontsource/special-elite/latin-400.css'),
  arcade: () => Promise.all([import('@fontsource/press-start-2p/latin-400.css'), import('@fontsource/vt323/latin-400.css')]),
  comic: () =>
    Promise.all([
      import('@fontsource/bangers/latin-400.css'),
      import('@fontsource/comic-neue/latin-400.css'),
      import('@fontsource/comic-neue/latin-700.css'),
    ]),
  school: () =>
    Promise.all([import('@fontsource-variable/playwrite-fr-moderne/wght.css'), import('@fontsource/patrick-hand/latin-400.css')]),
  mission: () =>
    Promise.all([
      import('@fontsource-variable/space-grotesk/wght.css'),
      import('@fontsource/space-mono/latin-400.css'),
      import('@fontsource/space-mono/latin-700.css'),
    ]),
};

/** Loads the fonts of a theme; a failure only leaves the fallback fonts. */
export function loadThemeFonts(theme: NotebookTheme): void {
  FONTS[theme]().catch(() => {});
}

let active: ActiveTheme = PAPER;
const listeners = new Set<() => void>();

function apply(next: ActiveTheme): void {
  if (next.theme === active.theme && next.startedOn === active.startedOn) return;
  active = next;
  const root = document.documentElement;
  if (next.theme === 'paper') delete root.dataset.theme;
  else root.dataset.theme = next.theme;
  loadThemeFonts(next.theme);
  for (const listener of listeners) listener();
}

// Themes of the notebooks seen so far: a page of a notebook takes its look at
// once, without waiting for the notebook to load again.
const known = new Map<string, ActiveTheme>();

/**
 * The theme to show for what the server sent: a server older than themes sends
 * none, a newer one may send a theme this app does not know. Both show as paper.
 */
function knownTheme(value: unknown): NotebookTheme {
  return (NOTEBOOK_THEMES as readonly unknown[]).includes(value) ? (value as NotebookTheme) : 'paper';
}

export function rememberNotebooks(notebooks: ThemeSource[]): void {
  for (const nb of notebooks) known.set(nb.id, { theme: knownTheme(nb.theme), startedOn: nb.firstOccurredOn ?? null });
}

/**
 * Shows the current page in the theme of notebook `notebookId` while it is mounted.
 * `loaded` is the notebook when the page loads it anyway: `null` while it does,
 * so that the theme is not fetched twice. Left out, the hook fetches it if needed.
 */
export function useNotebookTheme(notebookId: string | undefined, loaded?: ThemeSource | null): void {
  const source = loaded && loaded.id === notebookId ? loaded : null;
  useLayoutEffect(() => {
    if (!notebookId) return;
    if (source) rememberNotebooks([source]);
    let alive = true;
    const seen = known.get(notebookId);
    if (seen) apply(seen);
    else if (loaded === undefined) {
      api.notebook(notebookId).then(
        (nb) => {
          rememberNotebooks([nb]);
          if (alive) apply(known.get(notebookId) ?? PAPER);
        },
        () => {},
      );
    }
    return () => {
      alive = false;
      apply(PAPER);
    };
    // The notebook object changes on every load; only its theme matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notebookId, source?.theme, source?.firstOccurredOn, loaded === undefined]);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useActiveTheme(): ActiveTheme {
  return useSyncExternalStore(subscribe, () => active);
}

/** The message key a theme uses in place of `key`: `theme.<theme>.<key>` when it defines one. */
export function themedKey(theme: NotebookTheme, key: MessageKey): MessageKey {
  const own = `theme.${theme}.${key}`;
  return own in fr ? (own as MessageKey) : key;
}

/** `t`, with the words of the active theme where it has its own. */
export function useThemeText(): Translate {
  const { t } = useI18n();
  const { theme } = useActiveTheme();
  return (key, params) => t(themedKey(theme, key), params);
}

/** Days from the notebook's first memory to `iso`, counted by the mission theme. */
export function missionDay(startedOn: string, iso: string): number {
  return Math.round((parseIsoDate(iso).getTime() - parseIsoDate(startedOn).getTime()) / 86_400_000);
}
