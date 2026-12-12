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

No configuration is needed in development. For production copy `.env.example`
to `.env`; `APP_SECRET_KEY` is then required. The first account can be created
freely; every later one needs an invitation to a notebook (`REGISTRATION=invite`,
the default).

Recording audio needs a secure page: HTTPS, or `localhost`. Over plain HTTP the
editor offers to import an audio file instead.

## Android

```bash
npm run android:sync                    # build the web app, copy it into android/
cd android && ./gradlew assembleDebug   # needs JDK 21 and the Android SDK
```

The app asks for the address of the server at first launch
(`VITE_DEFAULT_SERVER` pre-fills it at build time). The server must be served
over HTTPS: Android refuses clear-text traffic. CI builds a debug APK for every
commit of `main`.

## Immich

Each user connects their own Immich in Settings, with the server address and an
API key limited to `asset.read`, `asset.view` and `person.read`. The key is
checked, then stored encrypted; it never goes back to a client. The picker
searches by date (it opens on the day of the memory), by person and by
description (Immich smart search).

The integration reads only, through `GET /api/api-keys/me`, `GET /api/people`,
`POST /api/search/metadata`, `POST /api/search/smart`, `GET /api/assets/{id}`
and `GET /api/assets/{id}/thumbnail`. Search uses the `filter` syntax
introduced in Immich 3.2.0. Checked against the OpenAPI specifications of
Immich 3.4.2 and 4.0.0-rc.

If Immich is reached on a private address (LAN, Tailscale), set
`IMMICH_ALLOW_PRIVATE_HOSTS=true`; otherwise such addresses are refused, so
that a user cannot make the server fetch internal services.

## Data

Everything lives in `DATA_DIR` (default `./data`): `memories.db` (SQLite) and
`media/`, one folder per photo or recording. Back up the whole folder.
