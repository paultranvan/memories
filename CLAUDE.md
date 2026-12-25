# CLAUDE.md

Guidance for coding agents working in this repository.

## What this is

Memories is a self-hosted shared journal (text, photos, audio) organised in
notebooks with members. One Node process serves a JSON API and the web app; the
Android app is the same web app in a Capacitor shell. See `README.md`.

## Commands

```bash
npm run dev        # tsx-watch server (:3000) + Vite (:5173, proxies /api)
npm test           # vitest: src/server/*.test.ts and src/web/app.test.tsx
npm run lint       # tsc --noEmit for the server and the client (no ESLint)
npm run build      # Vite -> dist/web, esbuild -> dist/server
```

Single test: `npx vitest run src/server/app.test.ts -t "<pattern>"`.

## Layout

- `src/shared/api.ts`: the API contract (DTO types, kinds, locales), imported
  by both sides. Change it first when an endpoint changes.
- `src/server/`: Hono app.
  - `app.ts` builds the context (`AppContext`: env, db, media folder, login
    limiters) and mounts the routes. Public routes are registered before
    `requireAuth`; everything after it needs a session. Only small bodies are
    accepted before it; the upload route sets its own limit after the checks.
  - `routes/`: `auth`, `notebooks` (members, invitations), `memories`
    (timeline, search, on-this-day), `media` (uploads, file serving), `immich`,
    `shares` (public links: the members' API under `/api`, and the public
    routes mounted at `/s` by `buildApp`, outside `/api`, with no session).
  - `share-page.ts`: the server-rendered page of a public link
    (`/s/<token>`), read by messaging apps for its Open Graph preview. No
    script, every user value escaped, strict CSP; labels come from the
    client's `i18n/` files.
  - `access.ts`: every access check. A non-member gets 404, never 403.
  - `migrations.ts`: SQL migrations as strings, applied at startup. Never edit
    a shipped migration; add one.
  - `immich.ts`: Immich client and the private-address guard. The Immich
    server is user-chosen and untrusted: answers are size-limited and parsed
    with zod; the address is checked in the connection's own DNS lookup.
  - `login-limiter.ts`, `client-address.ts`: attempts are counted per client
    address (from `X-Forwarded-For` behind a local proxy), per account and both.
  - `media-store.ts`: files on disk, thumbnails and previews with sharp. Disk
    space is scarce: a photo is kept as preview and thumbnail only, never as
    received.
  - `prune-originals.ts`: `npm run media:prune`, a second build entry that
    deletes the originals kept by versions up to 0.1.2.
- `src/web/`: React client, hash router, hand-written CSS (`styles.css`).
  - `api.ts`: fetch client; the session token is a bearer header, so protected
    images and audio are fetched as blobs (`lib/media.ts`), not `<img src>`.
  - `lib/compress-video.ts`: videos are re-encoded in the browser (Mediabunny
    over WebCodecs) before upload, and refused when the device cannot. Loaded
    on demand; its workers need `worker-src blob:` in the CSP of `index.ts`.
    It only runs in a real browser: the client tests stand in for it.
  - `lib/share-target.ts`: audio shared from other apps to the Android app.
    Fetches the `content://` files the native plugin passes, keeps the audio
    ones in memory and opens `/share` (`pages/Share.tsx`, pick a notebook);
    the memory form takes them once. `lib/audio-files.ts` types untyped files
    from their extension and reads durations without holding the form.
  - `components/ZoomableImage.tsx`: the full-screen photo of `PhotoList`,
    zoomed and panned with Pointer Events and a CSS transform; the arithmetic
    (clamping, zoom around a point) is in `lib/zoom.ts`, pure and unit-tested.
    Touch taps are recognised from pointer events; mouse double clicks are the
    browser's dblclick, and a mouse click closes only on the background.
    `lib/modal.ts` makes the view modal (page behind inert, still, focus kept).
  - `lib/theme.ts`: notebook themes. `useNotebookTheme` sets `data-theme` on
    the root element while a notebook's page is shown and loads that theme's
    fonts on demand; `useThemeText` reads `theme.<id>.<key>` before `<key>`, for
    interface words only, never members' content. Theme styles are blocks keyed
    on `[data-theme='…']` in `styles.css`, each with a dark version. The public
    page `/s/<token>` is never themed.
  - `i18n/fr.ts` defines the message keys; `en.ts` must provide the same ones.
- `android/`: Capacitor project, committed. `npm run android:sync` refreshes it.
  - `app/src/main/java/com/paultranvan/memories/ShareTargetPlugin.java`: the
    app's own Capacitor plugin (registered in `MainActivity`), receiving
    `SEND`/`SEND_MULTIPLE` intents for audio. It passes URIs, names and types
    only, never copies, and refuses non-`content://` URIs and the app's own
    providers.

- `scripts/icons.mjs` (`npm run icons`): the app's icon, a box of old photos,
  drawn once as constants, and every image made from it: `public/icon.svg`,
  the Android launcher icons (square, round, adaptive foreground, monochrome
  layer for themed icons), the notification icon `ic_stat_memories` and the
  splash images, all under `android/app/src/main/res/`. The outputs are
  committed; change the drawing in the script and run it again, never edit
  them by hand.

## Conventions

- Errors are `ApiError(status, code)`; the client maps `code` to a message
  `error.<code>` in `i18n/`. A new code needs both translations.
- Sessions, invitations and public-link tokens are stored as SHA-256 digests;
  passwords with scrypt; Immich API keys, and a copy of each public-link token
  (so members can copy the link again), encrypted with `APP_SECRET_KEY`.
  Nothing secret is ever returned by the API, except a link's token to members.
- A memory's date is a calendar date (`YYYY-MM-DD`), never an instant.
- The full-text index (`memories_fts`) is maintained by the application: call
  `reindexMemory` in the transaction that changes a memory.
- User-facing text is French and English; code, comments and docs are English.
- Tests run the real app in-process (`createTestApp`), and the client tests
  route `fetch` to it: prefer extending those over mocking.
