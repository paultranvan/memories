// The page a public link opens (`/s/<token>`), rendered here because
// messaging apps read its Open Graph tags without running any script, and
// never send the URL fragment the web app routes with. The page holds no
// script at all, and every value that comes from a user is escaped.

import type { Locale, MemoryKind } from '../shared/api';
import { en } from '../web/i18n/en';
import { fr, type MessageKey } from '../web/i18n/fr';
import type { MediaRow } from './access';

const MESSAGES: Record<Locale, Record<MessageKey, string>> = { fr, en };
const OG_LOCALES: Record<Locale, string> = { fr: 'fr_FR', en: 'en_US' };

export const SHARE_PAGE_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
};

/** French unless the reader's browser prefers English to it. */
export function pickLocale(acceptLanguage: string | undefined): Locale {
  const ranked = (acceptLanguage ?? '')
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find(Boolean);
      return { lang: tag.trim().slice(0, 2).toLowerCase(), q: q === undefined ? 1 : Number(q), index };
    })
    .filter((x) => x.q > 0 && (x.lang === 'fr' || x.lang === 'en'))
    .sort((a, b) => b.q - a.q || a.index - b.index);
  return (ranked[0]?.lang as Locale | undefined) ?? 'fr';
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function message(locale: Locale, key: MessageKey, params: Record<string, string> = {}): string {
  return MESSAGES[locale][key].replace(/\{(\w+)\}/g, (all, name: string) => params[name] ?? all);
}

/** A memory's date is a calendar date: formatted as such, never shifted by a time zone. */
export function formatCalendarDate(iso: string, locale: Locale): string {
  const [y = 1970, m = 1, d = 1] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

function formatInstant(ms: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(new Date(ms));
}

function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export interface SharedMemory {
  kind: MemoryKind;
  title: string;
  body: string;
  occurredOn: string;
}

export interface SharePageInput {
  locale: Locale;
  memory: SharedMemory;
  media: MediaRow[];
  token: string;
  /** Absolute origin of the server, for og:url and og:image. */
  origin: string;
  expiresAt: number | null;
  /** True when `preview.jpg` can be drawn (a media item has a preview). */
  hasImage: boolean;
}

const STYLE = `
:root {
  color-scheme: light dark;
  --bg: #f6f1e7; --surface: #fffdf8; --ink: #2b2620; --muted: #776c5f; --line: #e2d9c8; --accent: #b9502f;
  --kind-first_time: #b9502f; --kind-quote: #2f6a8c; --kind-milestone: #4d7a3c; --kind-moment: #7c5fa0;
  --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif;
  --sans: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1b1814; --surface: #25211b; --ink: #efe8db; --muted: #a59a89; --line: #3b342a; --accent: #e3805f;
    --kind-first_time: #e3805f; --kind-quote: #7db5d6; --kind-milestone: #93c07f; --kind-moment: #b9a0d9;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.55 var(--sans); -webkit-text-size-adjust: 100%; }
main { max-width: 680px; margin: 0 auto; padding: 32px 18px 48px; }
article { background: var(--surface); border: 1px solid var(--line); border-radius: 16px; padding: 22px 20px; }
.date { color: var(--muted); font-size: 0.9rem; margin: 0 0 8px; }
.kind { display: inline-block; font-size: 0.8rem; font-weight: 600; color: var(--kind); border: 1px solid currentColor; border-radius: 999px; padding: 1px 10px; }
h1 { font: 600 1.6rem/1.25 var(--serif); margin: 12px 0 0; overflow-wrap: anywhere; }
.body { white-space: pre-wrap; overflow-wrap: anywhere; margin: 14px 0 0; }
.quote { white-space: pre-wrap; overflow-wrap: anywhere; font: italic 1.3rem/1.45 var(--serif); margin: 16px 0 0; padding-left: 14px; border-left: 3px solid var(--kind); }
.media { display: grid; gap: 12px; margin-top: 18px; }
.media img, .media video { display: block; width: 100%; height: auto; border-radius: 12px; background: var(--line); }
.media audio { width: 100%; }
footer { color: var(--muted); font-size: 0.85rem; text-align: center; margin-top: 20px; }
footer p { margin: 4px 0; }
.invalid { text-align: center; padding-top: 18vh; }
.invalid h1 { margin: 0 0 8px; }
.invalid p { color: var(--muted); margin: 0; }
`;

function kindStyle(kind: MemoryKind): string {
  return `--kind: var(--kind-${kind})`;
}

export function renderSharePage(input: SharePageInput): string {
  const { locale, memory, media, token, origin, expiresAt, hasImage } = input;
  const e = escapeHtml;
  const kindLabel = message(locale, `kind.${memory.kind}`);
  const date = formatCalendarDate(memory.occurredOn, locale);
  const title =
    memory.title || (memory.kind === 'quote' && memory.body ? excerpt(memory.body, 80) : '') || kindLabel;
  const description = memory.body ? `${date} · ${excerpt(memory.body, 200)}` : date;
  const base = `/s/${encodeURIComponent(token)}`;
  const pageUrl = `${origin}${base}`;
  const file = (m: MediaRow, variant: string) => `${base}/media/${encodeURIComponent(m.id)}/${variant}`;

  const head = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${e(title)}</title>`,
    `<meta name="description" content="${e(description)}">`,
    '<meta property="og:type" content="article">',
    '<meta property="og:site_name" content="Memories">',
    `<meta property="og:locale" content="${OG_LOCALES[locale]}">`,
    `<meta property="og:title" content="${e(title)}">`,
    `<meta property="og:description" content="${e(description)}">`,
    `<meta property="og:url" content="${e(pageUrl)}">`,
    ...(hasImage
      ? [
          `<meta property="og:image" content="${e(`${pageUrl}/preview.jpg`)}">`,
          '<meta property="og:image:type" content="image/jpeg">',
          '<meta name="twitter:card" content="summary_large_image">',
        ]
      : ['<meta name="twitter:card" content="summary">']),
    `<meta name="twitter:title" content="${e(title)}">`,
    `<meta name="twitter:description" content="${e(description)}">`,
    `<style>${STYLE}</style>`,
  ];

  const items: string[] = [];
  for (const m of media) {
    if (m.kind === 'photo') {
      const size = m.width && m.height ? ` width="${m.width}" height="${m.height}"` : '';
      items.push(`<img src="${e(file(m, 'preview'))}" alt=""${size} loading="lazy">`);
    }
  }
  for (const m of media) {
    if (m.kind === 'video') {
      const poster = m.has_thumb ? ` poster="${e(file(m, 'preview'))}"` : '';
      const size = m.width && m.height ? ` width="${m.width}" height="${m.height}"` : '';
      items.push(`<video controls playsinline preload="none"${poster}${size} src="${e(file(m, 'video'))}"></video>`);
    }
  }
  for (const m of media) {
    if (m.kind === 'audio') items.push(`<audio controls preload="none" src="${e(file(m, 'audio'))}"></audio>`);
  }

  const body = [
    `<article style="${e(kindStyle(memory.kind))}">`,
    `<p class="date">${e(date)}</p>`,
    `<span class="kind">${e(kindLabel)}</span>`,
    memory.title ? `<h1>${e(memory.title)}</h1>` : '',
    memory.body ? `<p class="${memory.kind === 'quote' ? 'quote' : 'body'}">${e(memory.body)}</p>` : '',
    items.length ? `<div class="media">${items.join('')}</div>` : '',
    '</article>',
    '<footer>',
    expiresAt !== null ? `<p>${e(message(locale, 'publicPage.validUntil', { date: formatInstant(expiresAt, locale) }))}</p>` : '',
    `<p>${e(message(locale, 'publicPage.sharedFrom'))}</p>`,
    '</footer>',
  ];

  return `<!doctype html>\n<html lang="${locale}">\n<head>\n${head.join('\n')}\n</head>\n<body>\n<main>\n${body.filter(Boolean).join('\n')}\n</main>\n</body>\n</html>\n`;
}

export function renderInvalidPage(locale: Locale): string {
  const e = escapeHtml;
  const title = message(locale, 'publicPage.invalid');
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${e(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main class="invalid">
<h1>${e(title)}</h1>
<p>${e(message(locale, 'publicPage.invalidHint'))}</p>
</main>
</body>
</html>
`;
}
