# Memories

A shared journal of the moments worth keeping: first times, little phrases,
milestones. Text, photos and voice recordings, in notebooks that several people
(typically two parents) read and write together.

- **Notebooks** are free-form: one per child, per trip, per family. Each has its
  own members, invited by a one-time link.
- **Memories** have a date, a kind (first time, quote, milestone, moment), free
  tags, photos and audio clips. The timeline is chronological and can be
  filtered by kind or tag and searched in full text.
- **Photos** are uploaded directly or linked from an [Immich](https://immich.app)
  library. A linked photo keeps its original in Immich; a preview is copied
  here so that every member sees it, with or without an Immich account.
- **Videos** are compressed on the phone or in the browser before they are
  sent (720p, about 15 MB per minute), or linked from Immich: the video is
  copied as Immich plays it (its web transcode when there is one), with its
  preview as poster, under the same size limit as an upload.
- **Audio** is recorded in the app or imported as files, such as voice notes
  saved from WhatsApp or Telegram. In the Android app, a voice note can also be
  shared from another app (Share → Memories): pick a notebook and the memory
  form opens with the audio attached.
- **Public links**: a member can open one memory to people without an
  account. The link is temporary by default (1 week; 1 day or 1 month on
  request), or has no end date until sharing stops. Pasted into a messaging
  app, it shows a preview (title, start of the text, first photo), rendered by
  the server at `/s/<token>`. Sharing again replaces the link.
- **"On this day"** brings back the memories of the same day in earlier years.
- French and English interface.

It is self-hosted: one Node process (Hono, SQLite) serves the API and the web
app. The Android app is the same web app in a Capacitor shell, pointed at your
server.

## Development

Requires Node 22 or later.

```bash
npm install
npm run dev      # server on :3000, web app on http://localhost:5173
npm test         # server tests, plus the client driven against the real server
npm run lint     # type-check (server and client)
npm run build    # dist/web and dist/server
npm start        # run the build
```

`npm run dev` needs no configuration. Anywhere else copy `.env.example` to
`.env`: `NODE_ENV` defaults to `production`, where `APP_SECRET_KEY` is
required. The first account can be created freely; every later one needs an
invitation to a notebook (`REGISTRATION=invite`, the default).

Recording audio needs a secure page: HTTPS, or `localhost`. Importing audio
files works everywhere.

## Android

```bash
npm run android:sync                    # build the web app, copy it into android/
cd android && ./gradlew assembleDebug   # needs JDK 21 and the Android SDK (ANDROID_HOME)
```

The app asks for the address of the server at first launch
(`VITE_DEFAULT_SERVER` pre-fills it at build time). The server must be served
over HTTPS: Android refuses clear-text traffic. CI builds a debug APK for every
commit of `main`.

A tag `vX.Y.Z` builds a signed release APK and sends it to the testers of
Firebase App Distribution (`.github/workflows/distribute.yml`, which lists the
secrets it needs). The version code is `X*10000 + Y*100 + Z`. The release key
must never change: Android refuses an update signed with another key.

Push notifications (another member added a memory) go through Firebase Cloud
Messaging. The app registers for them only when built with
`android/app/google-services.json`, which is never committed: CI writes it from
the `GOOGLE_SERVICES_JSON` secret (base64), and builds without push when the
secret is absent. The server sends them when `FCM_SERVICE_ACCOUNT_FILE` names a
service-account key of the same Firebase project; unset, nothing is sent. A
notification carries the notebook's name and the author's name, never the
memory itself.

To find where notifications stop: the server logs at startup whether push is
enabled (and for which Firebase project), then one line per added memory with
counts only (devices, sent, forgotten, failed) and FCM's error code for each
refusal. In the app, Settings › Notifications shows this device's state, what
the server knows of it, and a button to register again. A permission granted
in Android's settings is picked up when the app returns to the foreground.

The SDK needs `platform-tools`, `platforms;android-37.0` and
`build-tools;36.0.0`; with the licences accepted, Gradle fetches what is missing.

## Deployment

The server binds to `127.0.0.1`; put it behind a reverse proxy that terminates
TLS and lets uploads of `MAX_UPLOAD_MB` through. The proxy must run on the same
machine or on a private address, and add the client to `X-Forwarded-For` (Apache
and nginx `proxy_add_x_forwarded_for` do): login attempts are counted per
client address, and without it every visitor counts as one.

Public links to memories live outside `/api`, at `/s/<token>`: the proxy must
pass `/s/` through to the server as it does `/api/`. Their page gives
messaging apps absolute addresses (`og:url`, `og:image` for the preview
image): set `PUBLIC_URL` to the origin users reach, or let the proxy send
`X-Forwarded-Host` (and `X-Forwarded-Proto`, https by default), believed only
from a local proxy as above; otherwise the request's own host is used. The
token is part of the path, so it appears in the proxy's access logs: keep them
private, or leave `/s/` out of them.

Decoding a photo takes memory in proportion to its pixels: images above
60 megapixels (30 for anything but JPEG) are refused and one is decoded at a
time, which still peaks at 300 to 400 MB for the worst files. Give the service
a memory limit (`MemoryMax=` with systemd) so that a bad file restarts it
rather than starving the machine.

```bash
npm ci --ignore-scripts && npm rebuild better-sqlite3
npm run build
npm prune --omit=dev --ignore-scripts
node dist/server/index.js   # reads the environment, or .env through `npm start`
```

What must be kept between releases is `DATA_DIR` and `APP_SECRET_KEY`. The key
encrypts the stored Immich API keys and the tokens of public links (so that
members can copy a link again): if it is lost, users connect Immich again,
current public links can no longer be shown and are dropped when a member
opens their panel (until then they keep working), and nothing else is
affected.

Create the first account as soon as the server is reachable: it is the only one
that needs no invitation. Setting `FIRST_ACCOUNT_EMAIL` reserves it for your
email, so that nobody takes it in between.

## Immich

Each user connects their own Immich in Settings, with the server address and an
API key limited to `asset.read`, `asset.view` and `person.read`. The key is
checked, then stored encrypted; it never goes back to a client. The picker
searches photos and videos by date (it opens on the day of the memory), by
person and by description (Immich smart search).

The integration reads only, through `GET /api/api-keys/me`, `GET /api/people`,
`POST /api/search/metadata`, `POST /api/search/smart`, `GET /api/assets/{id}`
`GET /api/assets/{id}/thumbnail` and `GET /api/assets/{id}/video/playback`
(which needs `asset.view` too). Search uses the `filter` syntax
introduced in Immich 3.2.0. Checked against the OpenAPI specifications of
Immich 3.4.2 and 4.0.0-rc.

The Immich address must be `https://` and public. Private addresses and the
server's own are refused, checked on the connection itself, so that a user
cannot make the server call internal services; answers are size-limited and
validated, since the server at that address is whatever a user typed. If your
Immich is reached on a private address (LAN, Tailscale), set
`IMMICH_ALLOW_PRIVATE_HOSTS=true`: this lifts those checks for every user and
accepts `http://`.

## Data

Everything lives in `DATA_DIR` (default `./data`): `memories.db` (SQLite) and
`media/`, one folder per photo, video or recording. Back up the whole folder.

Disk space is spared where it can be:

- A photo is kept as a preview (2048 px, WebP) and a thumbnail; the file
  received is not stored. Keep your originals elsewhere (your phone, Immich).
- A video is re-encoded by the app before it is sent: 720p at 2 Mbit/s, in MP4
  (H.264) or, where the browser cannot encode that, WebM (VP9). A device that
  cannot encode refuses the video instead of sending the heavy file. The
  server stores what it receives, up to `MAX_UPLOAD_MB`.

Versions up to 0.1.2 kept the original of every uploaded photo. To see what
these take, then delete them, with the environment of the server:

```bash
npm run media:prune              # reports, deletes nothing
npm run media:prune -- --delete  # deletes the originals for good
```

Previews and thumbnails are untouched. Take a backup first if these files are
your only copy of the photos.
