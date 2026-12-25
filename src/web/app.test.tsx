// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { File as NodeFile } from 'node:buffer';
import sharp from 'sharp';
import { createTestApp, type TestApp } from '../server/test-helpers';

// Stands in for the native push plugin: in a browser it must never be called.
// Like Capacitor's proxy, it answers `then` with a method that never calls
// back, so that resolving a promise with the plugin itself hangs here too.
const pushPlugin = vi.hoisted(() => ({
  then: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  createChannel: vi.fn(),
  addListener: vi.fn(),
}));
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: pushPlugin }));

// The real client against the real server: `fetch` is routed to the Hono app,
// so these tests cover the contract between the two, end to end.
let t: TestApp;

beforeEach(() => {
  t = createTestApp({ registration: 'invite' });
  vi.stubGlobal('fetch', route);
  localStorage.clear();
  window.location.hash = '';
  vi.resetModules();
  for (const fn of Object.values(pushPlugin)) fn.mockReset();
});

afterEach(() => {
  // An app left mounted would keep following the address bar and the session of the next test.
  mounted?.unmount();
  mounted = null;
  cleanup();
  vi.unstubAllGlobals();
  t.close();
});

// jsdom's FormData and File are not Node's, and Node's Request cannot
// serialise them: encode the multipart body by hand, as a browser would.
async function multipart(form: FormData): Promise<{ body: ArrayBuffer; type: string }> {
  const boundary = `----memories-test-${Math.random().toString(16).slice(2)}`;
  const parts: Uint8Array[] = [];
  const text = (s: string) => parts.push(new TextEncoder().encode(s));
  for (const [name, value] of form.entries()) {
    if (typeof value === 'string') {
      text(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    } else {
      text(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${value.name}"\r\n`);
      text(`Content-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`);
      parts.push(new Uint8Array(await readBlob(value)));
      text('\r\n');
    }
  }
  text(`--${boundary}--\r\n`);
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((offset, p) => (body.set(p, offset), offset + p.length), 0);
  return { body: body.buffer, type: `multipart/form-data; boundary=${boundary}` };
}

async function route(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!(init?.body instanceof FormData)) return t.app.request(String(input), init);
  const { body, type } = await multipart(init.body);
  const headers = new Headers(init.headers);
  headers.set('Content-Type', type);
  // The server parses the body with Node's undici, which builds the files from
  // the global `File`, and checks them against it: give it Node's meanwhile.
  const jsdomFile = globalThis.File;
  globalThis.File = NodeFile as unknown as typeof File;
  try {
    return await t.app.request(String(input), { ...init, body, headers });
  } finally {
    globalThis.File = jsdomFile;
  }
}

function readBlob(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

// A memory with two uploaded photos, open on its page, and accessors for the full-screen view.
async function openPhotoMemory() {
  const alex = await t.register('alex');
  const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
  const memory = (await (
    await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token: alex.token,
      body: { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-05-02' },
    })
  ).json()) as { id: string };
  // Stored as the upload route does (jsdom's FormData does not reach the in-process server).
  const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#48a' } }).png().toBuffer();
  const { storePhoto } = await import('../server/media-store');
  const { insertMedia } = await import('../server/routes/media');
  const base = { memory_id: memory.id, source: 'upload' as const, immich_asset_id: null, immich_base_url: null, taken_at: null };
  for (const [position, id] of ['p1', 'p2'].entries()) {
    const stored = await storePhoto(t.ctx.mediaDir, id, png);
    insertMedia(t.ctx, { ...base, id, kind: 'photo', ...stored, duration_ms: null, position }, alex.user.id);
  }
  const { createObjectURL, revokeObjectURL } = URL;
  Object.assign(URL, { createObjectURL: () => 'blob:fetched', revokeObjectURL: () => {} });
  onTestFinished(() => {
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });

  localStorage.setItem('memories.token', alex.token);
  window.location.hash = `#/m/${memory.id}`;
  await start();
  await waitFor(() => expect(document.querySelectorAll('.photo-open')).toHaveLength(2));
  const dialog = () => document.querySelector('.lightbox');
  const area = () => document.querySelector<HTMLElement>('.zoomable')!;
  const transform = () => document.querySelector<HTMLElement>('.zoomable-content')!.style.transform;
  const scale = () => Number(/scale\(([\d.]+)\)/.exec(transform())![1]);
  const translateX = () => Number(/translate\((-?[\d.]+)px/.exec(transform())![1]);
  const open = async (i: number) => {
    // A real click focuses the button; jsdom's synthetic one does not.
    const button = document.querySelectorAll<HTMLElement>('.photo-open')[i]!;
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(dialog()).not.toBeNull());
    // The image is still the protected blob of the preview.
    await waitFor(() => expect(dialog()!.querySelector('img[src="blob:fetched"]')).not.toBeNull());
    // jsdom has no layout: the view is a phone screen, where the 64 x 48 photo is fitted to 400 x 300.
    area().getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 800 }) as DOMRect;
  };

  return { nb, dialog, area, scale, translateX, open };
}

let mounted: { unmount: () => void } | null = null;

async function start(): Promise<void> {
  mounted?.unmount();
  document.body.innerHTML = '<div id="root"></div>';
  // jsdom reports English; the suite reads the French interface.
  localStorage.setItem('memories.locale', 'fr');
  mounted = (await import('./main')).root;
}

const field = (label: string | RegExp) => screen.findByLabelText(label);
const type = async (label: string | RegExp, value: string) => fireEvent.change(await field(label), { target: { value } });
const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

// Selects files in a hidden file input the way a browser does: `files` is a live
// list, emptied when the handler resets `value` to ''.
function chooseFiles(input: HTMLInputElement, chosen: File[]): void {
  const live = [...chosen];
  const list = {
    get length() {
      return live.length;
    },
    item: (i: number) => live[i] ?? null,
    [Symbol.iterator]: () => live[Symbol.iterator](),
  };
  for (let i = 0; i < chosen.length; i++) Object.defineProperty(list, i, { get: () => live[i] });
  Object.defineProperty(input, 'files', { configurable: true, get: () => list });
  Object.defineProperty(input, 'value', {
    configurable: true,
    get: () => (live[0] ? `C:\\fakepath\\${live[0].name}` : ''),
    set: (v: string) => {
      if (v === '') live.length = 0;
    },
  });
  fireEvent.change(input);
}

async function signUp(name: string): Promise<void> {
  await type('Votre prénom', name);
  await type('E-mail', `${name.toLowerCase()}@example.test`);
  await type(/^Mot de passe/, `password-${name}`);
  // With an invitation the same words also label the tab above the form: submit with the last one.
  fireEvent.click((await screen.findAllByRole('button', { name: 'Créer un compte' })).at(-1)!);
}

describe('the app, from first launch to a shared memory', () => {
  it('creates the first account, a notebook and a memory, then finds it again', async () => {
    await start();
    await screen.findByText(/créez le premier/);
    await signUp('Alex');

    await click('Nouveau carnet');
    await type('Nom du carnet', 'Lou');
    await click('Créer');

    // The empty notebook invites to write; the + button opens the form.
    await screen.findByText(/Ce carnet est vide/);
    fireEvent.click(await screen.findByRole('link', { name: 'Nouveau souvenir' }));

    fireEvent.click(await screen.findByRole('radio', { name: 'Petite phrase' }));
    await type('Date', '2026-03-14');
    await type('Ce qui a été dit', 'Papa, la lune, elle nous suit !');
    const tags = await screen.findByPlaceholderText(/Prénom, lieu/);
    fireEvent.change(tags, { target: { value: 'Lune' } });
    fireEvent.keyDown(tags, { key: 'Enter' });
    await click('Enregistrer');

    // Saved: the memory page shows it in full.
    await screen.findByText('Papa, la lune, elle nous suit !');
    await screen.findByText('samedi 14 mars 2026');
    await screen.findByText('Noté par Alex');
    expect(t.ctx.db.prepare('SELECT kind, occurred_on FROM memories').all()).toEqual([
      { kind: 'quote', occurred_on: '2026-03-14' },
    ]);

    // Back in the timeline, filtering by kind and searching both find it.
    window.location.hash = `#/n/${(t.ctx.db.prepare('SELECT id FROM notebooks').get() as { id: string }).id}`;
    await screen.findByText('mars 2026');
    fireEvent.click(await screen.findByRole('button', { name: /Étapes/ }));
    await screen.findByText('Aucun souvenir ne correspond.');
    fireEvent.click(await screen.findByRole('button', { name: /Petites phrases/ }));
    await screen.findByText('Papa, la lune, elle nous suit !');
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'girafe' } });
    await screen.findByText('Aucun souvenir ne correspond.');
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'lune sui' } });
    await screen.findByText('Papa, la lune, elle nous suit !');
  });

  it('lets a second parent join through an invitation link and see the same memories', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token: alex.token,
      body: { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-05-02' },
    });
    const invite = (await (await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })).json()) as { token: string };

    window.location.hash = `#/invite/${invite.token}`;
    await start();
    await screen.findByText('alex vous invite à partager le carnet');
    await screen.findByText('Lou');
    await signUp('Sam');

    // The new account lands on its home page, with the shared notebook in it.
    fireEvent.click(await screen.findByRole('link', { name: /Lou/ }));
    await screen.findByText('Premiers pas');
    await waitFor(() =>
      expect(t.ctx.db.prepare("SELECT COUNT(*) AS n FROM notebook_members WHERE role = 'member'").get()).toEqual({ n: 1 }),
    );
  });

  it('refreshes the timeline to show a memory added from another phone', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token: alex.token,
      body: { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-05-02' },
    });

    localStorage.setItem('memories.token', alex.token);
    window.location.hash = `#/n/${nb.id}`;
    await start();
    await screen.findByText('Premiers pas');

    // Another member writes from their own phone: the open timeline does not know yet.
    await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token: alex.token,
      body: { kind: 'quote', body: 'Encore une histoire !', occurredOn: '2026-06-10' },
    });
    expect(screen.queryByText('Encore une histoire !')).toBeNull();

    const refresh = await screen.findByRole('button', { name: 'Actualiser' });
    fireEvent.click(refresh);
    await screen.findByText('Encore une histoire !');
    screen.getByText('Premiers pas');
    await waitFor(() => expect(refresh.hasAttribute('disabled')).toBe(false));
  });

  it('attaches photos from the gallery and the camera to a memory, with previews before saving', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    localStorage.setItem('memories.token', alex.token);
    // jsdom has no object URLs: a chosen file's URL carries its name; a photo fetched from the server is a plain Blob.
    URL.createObjectURL = (obj: Blob | MediaSource) => `blob:${obj instanceof File ? obj.name : 'fetched'}`;
    URL.revokeObjectURL = () => {};
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#48a' } }).png().toBuffer();

    window.location.hash = `#/n/${nb.id}/new`;
    await start();
    await type('Date', '2026-03-14');
    const gallery = document.querySelector<HTMLInputElement>('input[type=file][accept="image/*"][multiple]')!;
    const camera = document.querySelector<HTMLInputElement>('input[type=file][accept="image/*"][capture]')!;
    const photo = (name: string) => new File([png], name, { type: 'image/png' });
    // Previews of photos chosen in this form, not of those already saved.
    const previews = () => document.querySelectorAll('.editor-photo img[src$=".png"]');

    // Each photo, from the gallery or the camera, shows its preview at once.
    chooseFiles(gallery, [photo('beach.png'), photo('cake.png')]);
    await waitFor(() => expect(previews()).toHaveLength(2));
    chooseFiles(camera, [photo('camera.png')]);
    await waitFor(() => expect(previews()).toHaveLength(3));
    // The close button takes one back out.
    fireEvent.click(document.querySelector<HTMLButtonElement>('.editor-photo .remove')!);
    await waitFor(() => expect(previews()).toHaveLength(2));

    // Saving uploads the remaining two, and the memory page shows them.
    await click('Enregistrer');
    await waitFor(() => expect(document.querySelectorAll('.photo-list .photo-figure')).toHaveLength(2));
    expect(t.ctx.db.prepare('SELECT kind, source FROM media').all()).toEqual([
      { kind: 'photo', source: 'upload' },
      { kind: 'photo', source: 'upload' },
    ]);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 1 });

    // Editing the memory adds a photo the same way, to the same memory.
    const memory = t.ctx.db.prepare('SELECT id FROM memories').get() as { id: string };
    window.location.hash = `#/m/${memory.id}/edit`;
    await waitFor(() => expect(document.querySelector('input[type=file][capture]')).not.toBeNull());
    chooseFiles(document.querySelector<HTMLInputElement>('input[type=file][capture]')!, [photo('later.png')]);
    await waitFor(() => expect(previews()).toHaveLength(1));
    expect(document.querySelector('.editor-photo img[src="blob:later.png"]')).not.toBeNull();
    await click('Enregistrer');
    await waitFor(() => expect(document.querySelectorAll('.photo-list .photo-figure')).toHaveLength(3));
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 1 });
  });

  it('refuses a file above the server limit when chosen, and says when sending a file fails', async () => {
    t.close();
    t = createTestApp({ registration: 'invite', maxUploadBytes: 1024 * 1024 });
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    localStorage.setItem('memories.token', alex.token);
    URL.createObjectURL = (obj: Blob | MediaSource) => `blob:${obj instanceof File ? obj.name : 'fetched'}`;
    URL.revokeObjectURL = () => {};
    const sent: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${String(input)}`);
      // A proxy or a cut connection drops the upload: no HTTP answer at all.
      if (init?.body instanceof FormData) return Promise.reject(new TypeError('Failed to fetch'));
      return route(input, init);
    });

    window.location.hash = `#/n/${nb.id}/new`;
    await start();
    await waitFor(() => expect(sent).toContain('GET /api/meta'));
    const gallery = document.querySelector<HTMLInputElement>('input[type=file][accept="image/*"][multiple]')!;
    const big = new File([new Uint8Array(2 * 1024 * 1024)], 'scan.png', { type: 'image/png' });
    chooseFiles(gallery, [big]);
    expect(await screen.findByText('« scan.png » est trop volumineux : 1 Mo au maximum.')).toBeTruthy();
    expect(document.querySelectorAll('.editor-photo')).toHaveLength(0);

    // A photo under the limit is kept; when sending it fails, the message does not blame the server.
    chooseFiles(gallery, [new File([new Uint8Array(1000)], 'small.png', { type: 'image/png' })]);
    await waitFor(() => expect(document.querySelectorAll('.editor-photo')).toHaveLength(1));
    await type('Titre', 'Plage');
    await click('Enregistrer');
    expect(await screen.findByText(/L'envoi d'un fichier a échoué/)).toBeTruthy();
    expect(screen.queryByText('Le serveur est injoignable. Vérifiez la connexion.')).toBeNull();
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 1 });
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
  });

  it('compresses a video on the device before sending it, and refuses one it cannot compress', async () => {
    t.close();
    t = createTestApp({ registration: 'invite', maxUploadBytes: 1024 * 1024 });
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    localStorage.setItem('memories.token', alex.token);
    URL.createObjectURL = () => 'blob:test';
    URL.revokeObjectURL = () => {};
    // jsdom decodes no video: reading the poster fails at once, as in a browser without the codec.
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: true,
      set(this: HTMLMediaElement) {
        queueMicrotask(() => this.dispatchEvent(new Event('error')));
      },
    });
    onTestFinished(() => void Object.defineProperty(HTMLMediaElement.prototype, 'src', src));

    // The encoders of a browser are not in jsdom: the compression is stood in for, its contract kept.
    const real = await vi.importActual<typeof import('./lib/compress-video')>('./lib/compress-video');
    const light = new Uint8Array([0, 0, 0, 0x10, ...new TextEncoder().encode('ftypisom'), 0, 0, 2, 0, 1, 2, 3]);
    const asked: { name: string; maxBytes: number | null | undefined }[] = [];
    vi.doMock('./lib/compress-video', () => ({
      ...real,
      compressVideo: async (file: File, options: import('./lib/compress-video').CompressOptions) => {
        asked.push({ name: file.name, maxBytes: options.maxBytes });
        options.onProgress?.(0.4);
        if (file.name === 'old-phone.mp4') throw new real.VideoCompressionError('unsupported');
        if (file.name === 'concert.mp4') throw new real.VideoCompressionError('too_long');
        if (file.name === 'notes.txt') throw new real.VideoCompressionError('unreadable');
        if (file.name === 'dense.mp4') return { file: new File([new Uint8Array(2 * 1024 * 1024)], 'dense.mp4', { type: 'video/mp4' }), durationMs: 9000 };
        return { file: new File([light], 'film.mp4', { type: 'video/mp4' }), durationMs: 4000 };
      },
    }));
    onTestFinished(() => vi.doUnmock('./lib/compress-video'));

    const sent: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return route(input, init);
    });
    window.location.hash = `#/n/${nb.id}/new`;
    await start();
    const videos = await waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('input[type=file][accept="video/*"]');
      expect(input).not.toBeNull();
      return input!;
    });
    await waitFor(() => expect(sent).toContain('GET /api/meta'));
    const choose = async (name: string) => {
      // Enabled again once the previous video has been dealt with.
      await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: /Ajouter une vidéo/ }).disabled).toBe(false));
      chooseFiles(videos, [new File([new Uint8Array(3 * 1024 * 1024)], name, { type: 'video/quicktime' })]);
    };

    // A device that cannot compress: the heavy file is refused, not sent as it is.
    await choose('old-phone.mp4');
    expect(await screen.findByText('Cet appareil ne peut pas compresser « old-phone.mp4 » : la vidéo n\'a pas été ajoutée.')).toBeTruthy();
    await choose('concert.mp4');
    expect(await screen.findByText('« concert.mp4 » est trop longue : même compressée, elle dépasserait 1 Mo.')).toBeTruthy();
    await choose('notes.txt');
    expect(await screen.findByText("« notes.txt » est illisible ou son format n'est pas pris en charge.")).toBeTruthy();
    // Compressed, but still above the limit of the server.
    await choose('dense.mp4');
    expect(await screen.findByText('« dense.mp4 » est trop volumineux : 1 Mo au maximum.')).toBeTruthy();
    expect(document.querySelectorAll('.editor-photo')).toHaveLength(0);

    // A film above the limit as filmed: what joins the form, and is sent, is the compressed file.
    await choose('film.mov');
    await waitFor(() => expect(document.querySelectorAll('.editor-photo')).toHaveLength(1));
    expect(document.querySelector('.editor-photo .video-badge')!.textContent).toContain('0:04');
    expect(asked.at(-1)).toEqual({ name: 'film.mov', maxBytes: 1024 * 1024 });
    await type('Titre', 'Premiers pas');
    await click('Enregistrer');
    await waitFor(() => expect(t.ctx.db.prepare('SELECT kind, mime, bytes, duration_ms FROM media').all()).toEqual([
      { kind: 'video', mime: 'video/mp4', bytes: light.length, duration_ms: 4000 },
    ]));
    await screen.findByRole('button', { name: 'Lire la vidéo' });
  });

  it('imports voice notes from other apps next to the recorder, typed from their extension', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    localStorage.setItem('memories.token', alex.token);
    URL.createObjectURL = (obj: Blob | MediaSource) => `blob:${obj instanceof File ? obj.name : 'fetched'}`;
    URL.revokeObjectURL = () => {};
    // Recording is possible, as in the Android app.
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported = () => true; });
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: { getUserMedia: vi.fn() } }));

    window.location.hash = `#/n/${nb.id}/new`;
    await start();
    // The recorder's button and the save button.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Enregistrer' })).toHaveLength(2));
    await screen.findByRole('button', { name: /Fichier audio/ });
    const input = document.querySelector<HTMLInputElement>('input[type=file][accept^="audio"]')!;
    expect(input.multiple).toBe(true);

    chooseFiles(input, [
      new File([new Uint8Array([1, 2, 3])], 'PTT-20261223-WA0001.opus'),
      new File([new Uint8Array([4, 5, 6, 7])], 'memo.m4a', { type: 'application/octet-stream' }),
    ]);
    // Added at once, without waiting for a duration that jsdom never reads.
    await waitFor(() => expect(document.querySelectorAll('.editor-audio')).toHaveLength(2));
    await type('Titre', 'Messages de mamie');
    fireEvent.click(document.querySelector<HTMLButtonElement>('.editor-actions button')!);
    await waitFor(() =>
      expect(t.ctx.db.prepare('SELECT kind, mime, bytes FROM media ORDER BY position').all()).toEqual([
        { kind: 'audio', mime: 'audio/ogg', bytes: 3 },
        { kind: 'audio', mime: 'audio/mp4', bytes: 4 },
      ]),
    );
  });

  it('adds audio shared from another app to the notebook chosen for it', async () => {
    const alex = await t.register('alex');
    const lou = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Vacances' } });
    localStorage.setItem('memories.token', alex.token);
    URL.createObjectURL = (obj: Blob | MediaSource) => `blob:${obj instanceof File ? obj.name : 'fetched'}`;
    URL.revokeObjectURL = () => {};

    await start();
    await screen.findByRole('button', { name: 'Nouveau carnet' });
    const { receiveSharedFiles } = await import('./lib/share-target');
    receiveSharedFiles([
      new File([new Uint8Array([1, 2, 3])], 'PTT-20261223-WA0002.opus'),
      new File([new Uint8Array([9])], 'photo.jpg', { type: 'image/jpeg' }),
    ]);

    await screen.findByText('Dans quel carnet ?');
    await screen.findByText('1 audio reçu');
    await screen.findByText(/PTT-20261223-WA0002\.opus/);
    expect(screen.queryByText(/photo\.jpg/)).toBeNull();
    fireEvent.click(await screen.findByRole('link', { name: /Lou/ }));

    await waitFor(() => expect(document.querySelectorAll('.editor-audio')).toHaveLength(1));
    expect(window.location.hash).toBe(`#/n/${lou.id}/new`);
    await click('Enregistrer');
    await waitFor(() =>
      expect(
        t.ctx.db.prepare('SELECT m.notebook_id, d.kind, d.mime FROM media d JOIN memories m ON m.id = d.memory_id').all(),
      ).toEqual([{ notebook_id: lou.id, kind: 'audio', mime: 'audio/ogg' }]),
    );

    // Used: the home page no longer sends to /share.
    window.location.hash = '#/';
    await screen.findByRole('button', { name: 'Nouveau carnet' });
    expect(window.location.hash).toBe('#/');
  });

  it('ignores the notebook list that arrives after the share page was cancelled', async () => {
    const alex = await t.register('alex');
    await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } });
    localStorage.setItem('memories.token', alex.token);

    await start();
    await screen.findByRole('link', { name: /Lou/ });
    // Hold back the answers to the notebook list asked for by the share page
    // (StrictMode asks twice), not those of the home page.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = route(input, init);
      const list = String(input).endsWith('/api/notebooks') && (init?.method ?? 'GET') === 'GET';
      if (list && window.location.hash === '#/share') {
        holding = true;
        await held;
      }
      return response;
    });
    const { receiveSharedFiles } = await import('./lib/share-target');
    receiveSharedFiles([new File([new Uint8Array([1, 2, 3])], 'note.m4a', { type: 'audio/mp4' })]);
    await screen.findByText('Dans quel carnet ?');
    await waitFor(() => expect(holding).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'Annuler' }));
    await screen.findByRole('link', { name: /Lou/ });
    expect(window.location.hash).toBe('#/');

    // The late answer, with a single notebook, must not open its form.
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(window.location.hash).toBe('#/');
    expect(screen.queryByText('Dans quel carnet ?')).toBeNull();
    expect(document.querySelector('.editor-actions')).toBeNull();
  });

  it('keeps audio shared while signed out until the sign-in, then opens the only notebook', async () => {
    const alex = await t.register('alex');
    const lou = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    URL.createObjectURL = (obj: Blob | MediaSource) => `blob:${obj instanceof File ? obj.name : 'fetched'}`;
    URL.revokeObjectURL = () => {};

    await start();
    const before = await screen.findByRole('button', { name: 'Se connecter' });
    const { receiveSharedFiles } = await import('./lib/share-target');
    receiveSharedFiles([new File([new Uint8Array([1, 2, 3, 4])], 'note.m4a', { type: 'audio/mp4' })]);
    // /share sends back to a new sign-in form: type in that one, not in the one it replaces.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Se connecter' })).not.toBe(before));

    await type('E-mail', 'alex@example.test');
    await type('Mot de passe', 'password-alex');
    await click('Se connecter');
    await waitFor(() => expect(window.location.hash).toBe(`#/n/${lou.id}/new`));
    await waitFor(() => expect(document.querySelectorAll('.editor-audio')).toHaveLength(1));
    await click('Enregistrer');
    await waitFor(() =>
      expect(t.ctx.db.prepare('SELECT kind, mime, bytes FROM media').all()).toEqual([{ kind: 'audio', mime: 'audio/mp4', bytes: 4 }]),
    );
  });

  it('refuses a wrong password with a readable message', async () => {
    await t.register('alex');
    await start();
    await type('E-mail', 'alex@example.test');
    await type('Mot de passe', 'not-the-password');
    await click('Se connecter');
    await screen.findByText('E-mail ou mot de passe incorrect.');
    // Without an invitation, no account can be created on this server.
    await screen.findByText(/il faut une invitation/);
    expect(screen.queryByRole('button', { name: 'Créer un compte' })).toBeNull();
  });

  it('shows a video of a memory with a play control and fetches it only when asked', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    const memory = (await (
      await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
        token: alex.token,
        body: { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-05-02' },
      })
    ).json()) as { id: string };
    // Stored as the upload route does (jsdom's FormData does not reach the in-process server).
    const mp4 = Buffer.from([0, 0, 0, 0x10, ...Buffer.from('ftypisom'), 0, 0, 2, 0]);
    const { storeVideo } = await import('../server/media-store');
    const { insertMedia } = await import('../server/routes/media');
    const stored = await storeVideo(t.ctx.mediaDir, 'v1', mp4, 'video/mp4');
    insertMedia(
      t.ctx,
      {
        id: 'v1',
        memory_id: memory.id,
        kind: 'video',
        source: 'upload',
        ...stored,
        width: 640,
        height: 360,
        duration_ms: 7000,
        immich_asset_id: null,
        immich_base_url: null,
        taken_at: null,
        position: 0,
      },
      alex.user.id,
    );

    // jsdom has no object URLs: record the files turned into one.
    const blobs: Blob[] = [];
    const created = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return `blob:test/${blobs.length}`;
    });
    const { createObjectURL, revokeObjectURL } = URL;
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: () => {} });
    onTestFinished(() => {
      Object.assign(URL, { createObjectURL, revokeObjectURL });
    });
    const requested: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      requested.push(String(input));
      return t.app.request(String(input), init);
    });

    localStorage.setItem('memories.token', alex.token);
    window.location.hash = `#/m/${memory.id}`;
    await start();
    await screen.findByText('Premiers pas');
    const play = await screen.findByRole('button', { name: 'Lire la vidéo' });
    await screen.findByText('0:07');
    expect(requested.some((url) => url.endsWith('/video'))).toBe(false);

    fireEvent.click(play);
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    const video = document.querySelector('video')!;
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.hasAttribute('playsinline')).toBe(true);
    expect(video.getAttribute('src')).toMatch(/^blob:test\//);
    expect(requested.filter((url) => url.endsWith('/video'))).toHaveLength(1);
    expect(blobs.at(-1)!.type).toBe('video/mp4');
  });
});

describe('push notifications', () => {
  it('zooms a photo in the full-screen view, closes on a tap only at the fitted size, and opens again at 1x', async () => {
    const { dialog, area, scale, open } = await openPhotoMemory();

    // The view opens fitted; a double click zooms in, a second one returns to the fitted size.
    await open(0);
    expect(scale()).toBe(1);
    fireEvent.doubleClick(area(), { clientX: 10, clientY: 10 });
    expect(scale()).toBeGreaterThan(1);
    fireEvent.doubleClick(area(), { clientX: 10, clientY: 10 });
    expect(scale()).toBe(1);

    // The wheel zooms too, never past the bounds.
    fireEvent.wheel(area(), { deltaY: -100000, clientX: 5, clientY: 5 });
    expect(scale()).toBe(5);
    fireEvent.wheel(area(), { deltaY: 100000, ctrlKey: true });
    expect(scale()).toBe(1);

    // Zoomed, a tap on the overlay does not close the view; Escape does.
    fireEvent.doubleClick(area());
    fireEvent.click(area());
    await new Promise((r) => setTimeout(r, 400));
    expect(dialog()).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(dialog()).toBeNull());

    // Opened again, it starts fitted; the close button closes it even zoomed.
    await open(0);
    expect(scale()).toBe(1);
    fireEvent.doubleClick(area());
    expect(scale()).toBeGreaterThan(1);
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    await waitFor(() => expect(dialog()).toBeNull());

    // Another photo starts fitted too, and at that size a tap on the overlay closes it.
    await open(1);
    expect(scale()).toBe(1);
    fireEvent.click(area());
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it('tells taps, double presses and gestures apart in the full-screen view, with real pointer sequences', async () => {
    const { dialog, area, scale, translateX, open } = await openPhotoMemory();
    await open(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
    const at = (pointerType: string, pointerId: number, x: number, y: number) => ({ pointerType, pointerId, isPrimary: pointerId === 1, button: 0, clientX: x, clientY: y });
    const down = (type: string, id = 1, x = 200, y = 400) => fireEvent.pointerDown(area(), at(type, id, x, y));
    const move = (type: string, id: number, x: number, y: number) => fireEvent.pointerMove(area(), at(type, id, x, y));
    const up = (type: string, id = 1, x = 200, y = 400) => fireEvent.pointerUp(area(), at(type, id, x, y));
    const mouseClick = (detail: number, x = 200, y = 400) => fireEvent.click(area(), { detail, clientX: x, clientY: y });
    const mouseDouble = (x = 200, y = 400) => fireEvent.doubleClick(area(), { detail: 2, clientX: x, clientY: y });

    // A mouse double click as a browser sends it, on a platform with a slow double-click time: the
    // second press 700 ms after the first. A click on the photo never closes, so it is not lost.
    down('mouse');
    up('mouse');
    mouseClick(1);
    await wait(700);
    expect(dialog()).not.toBeNull();
    down('mouse');
    up('mouse');
    mouseClick(2);
    mouseDouble();
    expect(scale()).toBe(2.5);
    await wait(1000);
    expect(dialog()).not.toBeNull();
    // Zoomed, the same slow double click returns to the fitted size.
    down('mouse');
    up('mouse');
    mouseClick(1);
    await wait(700);
    down('mouse');
    up('mouse');
    mouseClick(2);
    mouseDouble();
    expect(scale()).toBe(1);
    await wait(1000);
    expect(dialog()).not.toBeNull();

    // A second press held across what used to be the close deadline is still a double click.
    down('mouse');
    up('mouse');
    mouseClick(1);
    await wait(400);
    down('mouse');
    await wait(300);
    expect(dialog()).not.toBeNull();
    up('mouse');
    mouseClick(2);
    mouseDouble();
    expect(scale()).toBe(2.5);
    await wait(1000);
    expect(dialog()).not.toBeNull();

    // Touch: zoomed, a tap does not close; a double tap returns to the fitted size, and the browser's dblclick after it is ignored.
    down('touch');
    up('touch');
    mouseClick(1);
    await wait(1000);
    expect(dialog()).not.toBeNull();
    down('touch');
    up('touch');
    await wait(150);
    down('touch');
    up('touch');
    mouseClick(1);
    fireEvent.doubleClick(area());
    expect(scale()).toBe(1);
    // A double tap zooms in.
    down('touch');
    up('touch');
    await wait(150);
    down('touch');
    up('touch');
    expect(scale()).toBe(2.5);
    down('touch');
    up('touch');
    await wait(150);
    down('touch');
    up('touch');
    expect(scale()).toBe(1);

    // A pinch zooms around the fingers; the finger left pans; neither, nor the click after, closes the view.
    down('touch', 1, 150, 400);
    down('touch', 2, 250, 400);
    move('touch', 2, 350, 400);
    expect(scale()).toBeCloseTo(2);
    up('touch', 2, 350, 400);
    const before = translateX();
    move('touch', 1, 100, 400);
    expect(translateX()).toBeCloseTo(before - 50);
    up('touch', 1, 100, 400);
    mouseClick(1);
    await wait(1000);
    expect(dialog()).not.toBeNull();
    expect(scale()).toBeCloseTo(2);

    // Back to the fitted size once the touch gesture is over.
    await wait(100);
    mouseDouble();
    expect(scale()).toBe(1);

    // A mouse drag over the background is no click.
    down('mouse', 1, 200, 100);
    move('mouse', 1, 260, 100);
    up('mouse', 1, 260, 100);
    mouseClick(1, 260, 100);
    await wait(1000);
    expect(dialog()).not.toBeNull();
    // Zoomed, a click on the background does not close either.
    mouseDouble();
    expect(scale()).toBe(2.5);
    mouseClick(1, 200, 10);
    expect(dialog()).not.toBeNull();
    mouseDouble();
    expect(scale()).toBe(1);
    // At the fitted size, a click on the photo keeps the view, a click on the background closes it at once.
    mouseClick(1, 200, 400);
    await wait(2000);
    expect(dialog()).not.toBeNull();
    mouseClick(1, 200, 100);
    expect(dialog()).toBeNull();

    // A single touch tap at the fitted size closes once the double-tap time is over, not before.
    vi.useRealTimers();
    await open(0);
    down('touch');
    up('touch');
    await new Promise((r) => setTimeout(r, 150));
    expect(dialog()).not.toBeNull();
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it('keeps a zoomed photo within the screen when the screen turns, with no further gesture', async () => {
    // jsdom has no ResizeObserver: this one delivers size changes when told.
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: () => void) {}
        observe() {
          observers.push(this.callback);
        }
        disconnect() {
          observers.splice(observers.indexOf(this.callback), 1);
        }
      },
    );
    const { area, scale, open } = await openPhotoMemory();
    await open(0);
    const translate = () => {
      const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(document.querySelector<HTMLElement>('.zoomable-content')!.style.transform)!;
      return { x: Number(match[1]), y: Number(match[2]) };
    };
    // Portrait, 400 x 800: the 64 x 48 photo is fitted to 400 x 300. Zoom 5x and pan to its bottom right corner.
    fireEvent.wheel(area(), { deltaY: -100000, clientX: 400, clientY: 550 });
    expect(scale()).toBe(5);
    fireEvent.pointerDown(area(), { pointerType: 'mouse', pointerId: 1, button: 0, clientX: 200, clientY: 400 });
    fireEvent.pointerMove(area(), { pointerType: 'mouse', pointerId: 1, clientX: -5000, clientY: -5000 });
    fireEvent.pointerUp(area(), { pointerType: 'mouse', pointerId: 1, clientX: -5000, clientY: -5000 });
    expect(translate()).toEqual({ x: 400 - 400 * 5, y: 800 - 550 * 5 });

    // Landscape, 800 x 400: the photo is fitted to 533 x 400, at 5x 2667 x 2000.
    area().getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 }) as DOMRect;
    act(() => observers.forEach((notify) => notify()));
    const { x, y } = translate();
    const width = (400 * 4) / 3;
    const left = x + ((800 - width) / 2) * 5;
    expect(scale()).toBe(5);
    expect(left).toBeLessThanOrEqual(0);
    expect(left + width * 5).toBeGreaterThanOrEqual(800);
    expect(y).toBeLessThanOrEqual(0);
    // Left as it was, the bottom of the image would be at 50 px, leaving the screen mostly empty.
    expect(y + 400 * 5).toBeGreaterThanOrEqual(400);
  });

  it('locks the page behind the full-screen view, over the close button too, and unlocks it however the view goes', async () => {
    const { nb, dialog, area, scale, open } = await openPhotoMemory();
    const locked = () => document.documentElement.style.overflow === 'hidden' && document.body.style.overflow === 'hidden';
    expect(locked()).toBe(false);

    await open(0);
    expect(locked()).toBe(true);
    // Keys go to the dialog, not to the page or the photo button behind, which is inert.
    expect(document.activeElement).toBe(dialog());
    expect(document.getElementById('root')!.hasAttribute('inert')).toBe(true);
    // Tab and Shift+Tab stay inside the dialog, on its only control.
    const close = screen.getByRole('button', { name: 'Fermer' });
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(close);
    expect(fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(close);
    expect(fireEvent.keyDown(close, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(close);
    // Focus that left anyway is brought back by the next Tab.
    document.querySelector<HTMLElement>('.photo-open')!.focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    // A wheel or trackpad pinch over the close button neither reaches the page nor zooms the photo.
    expect(fireEvent.wheel(close, { deltaY: 120 })).toBe(false);
    expect(fireEvent.wheel(close, { deltaY: -40, ctrlKey: true })).toBe(false);
    expect(scale()).toBe(1);
    // Over the photo, the wheel is cancelled too, and zooms.
    expect(fireEvent.wheel(area(), { deltaY: -200, clientX: 200, clientY: 400 })).toBe(false);
    expect(scale()).toBeGreaterThan(1);
    // The close button and Escape still work, and unlock the page.
    fireEvent.click(close);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(locked()).toBe(false);
    expect(document.getElementById('root')!.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(document.querySelectorAll('.photo-open')[0]);
    await open(1);
    expect(locked()).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(dialog()).toBeNull());
    expect(locked()).toBe(false);

    // Leaving the page with the view open unlocks it as well.
    await open(0);
    window.location.hash = `#/n/${nb.id}`;
    await waitFor(() => expect(dialog()).toBeNull());
    expect(locked()).toBe(false);
  });

  it('registers nothing outside the Android app', async () => {
    const alex = await t.register('alex');
    const requested: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      requested.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return route(input, init);
    });
    localStorage.setItem('memories.token', alex.token);
    await start();
    await screen.findByRole('button', { name: 'Nouveau carnet' });

    window.location.hash = '#/settings';
    await click('Se déconnecter');
    await screen.findByText(/Créer un compte|Se connecter/);

    expect((await import('./lib/push')).pushAvailable).toBe(false);
    for (const fn of Object.values(pushPlugin)) expect(fn).not.toHaveBeenCalled();
    expect(requested.filter((r) => r.includes('/push-tokens'))).toEqual([]);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get()).toEqual({ n: 0 });
  });

  it('shows no notifications line in Settings outside the Android app', async () => {
    const alex = await t.register('alex');
    localStorage.setItem('memories.token', alex.token);
    await start();
    await screen.findByRole('button', { name: 'Nouveau carnet' });
    window.location.hash = '#/settings';
    await screen.findByRole('button', { name: 'Se déconnecter' });
    expect(screen.queryByText('Notifications')).toBeNull();
    expect(screen.queryByTestId('push-settings')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Réessayer' })).toBeNull();
  });

  /** The state machine with the plugin stood in for, against the real server. */
  async function controller(deviceToken: string, permission = 'granted') {
    const handlers: Record<string, (event: never) => void> = {};
    pushPlugin.checkPermissions.mockResolvedValue({ receive: permission });
    pushPlugin.requestPermissions.mockResolvedValue({ receive: permission });
    pushPlugin.createChannel.mockResolvedValue(undefined);
    pushPlugin.unregister.mockResolvedValue(undefined);
    pushPlugin.addListener.mockImplementation(async (event: string, handler: (event: never) => void) => {
      handlers[event] = handler;
      return { remove: vi.fn() };
    });
    pushPlugin.register.mockImplementation(async () => {
      handlers.registration?.({ value: deviceToken } as never);
    });
    const { api } = await import('./api');
    const { createPushController, loadPush } = await import('./lib/push');
    const push = createPushController({
      available: true,
      load: loadPush,
      api,
      now: () => 1_700_000_000_000,
    });
    const seen: string[] = [];
    push.subscribe(() => seen.push(push.getState().kind));
    return { push, seen, handlers };
  }

  it('moves to registered once the server has the token, and to error when it refuses', async () => {
    const alex = await t.register('alex');
    localStorage.setItem('memories.token', alex.token);
    const good = `tok-device-${'d'.repeat(40)}`;

    const { push, seen } = await controller(good);
    expect(push.getState()).toEqual({ kind: 'registering' });
    await push.start('en', 'New memories');
    await waitFor(() => expect(push.getState()).toEqual({ kind: 'registered', at: 1_700_000_000_000 }));
    expect(seen).toEqual(['registering', 'registered']);
    expect(pushPlugin.requestPermissions).not.toHaveBeenCalled();
    expect(t.ctx.db.prepare('SELECT token, locale FROM push_tokens').all()).toEqual([{ token: good, locale: 'en' }]);
    expect(localStorage.getItem('memories.pushToken')).toBe(good);
    await push.stop(true);

    // A token the server refuses (malformed): the API error code is kept.
    const bad = await controller('bad token');
    await bad.push.start('fr', 'Nouveaux souvenirs');
    await waitFor(() => expect(bad.push.getState()).toEqual({ kind: 'error', source: 'api', reason: 'invalid_request' }));
    await bad.push.stop(false);
  });

  it('keeps the plugin error, the denied state, and registers on return to the foreground once allowed', async () => {
    const alex = await t.register('alex');
    localStorage.setItem('memories.token', alex.token);
    const good = `tok-device-${'d'.repeat(40)}`;

    const failing = await controller(good);
    pushPlugin.register.mockImplementation(async () => {
      failing.handlers.registrationError?.({ error: 'SERVICE_NOT_AVAILABLE' } as never);
    });
    await failing.push.start('fr', 'Nouveaux souvenirs');
    expect(failing.push.getState()).toEqual({ kind: 'error', source: 'plugin', reason: 'SERVICE_NOT_AVAILABLE' });
    await failing.push.stop(false);

    // Denied at sign-in; allowed later in Android's settings.
    const { push } = await controller(good, 'denied');
    pushPlugin.register.mockClear();
    await push.start('fr', 'Nouveaux souvenirs');
    expect(push.getState()).toEqual({ kind: 'denied' });
    expect(pushPlugin.register).not.toHaveBeenCalled();

    pushPlugin.checkPermissions.mockResolvedValue({ receive: 'granted' });
    pushPlugin.requestPermissions.mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(push.getState().kind).toBe('registered'));
    // A return to the foreground never asks for the permission.
    expect(pushPlugin.requestPermissions).not.toHaveBeenCalled();
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get()).toEqual({ n: 1 });

    // Already registered: a further return does not register again.
    pushPlugin.register.mockClear();
    await push.resume();
    expect(pushPlugin.register).not.toHaveBeenCalled();
    await push.stop(true);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get()).toEqual({ n: 0 });
  });
});

describe('about', () => {
  it('shows the app version and the server commit in the settings', async () => {
    vi.stubEnv('VITE_APP_VERSION', '0.1.7');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const alex = await t.register('alex');
    localStorage.setItem('memories.token', alex.token);
    await start();
    await screen.findByRole('button', { name: 'Nouveau carnet' });

    window.location.hash = '#/settings';
    expect(await screen.findByText('Appli 0.1.7 · Serveur dev')).toBeTruthy();
  });

  it('shows dev for an app built without a version', async () => {
    const alex = await t.register('alex');
    localStorage.setItem('memories.token', alex.token);
    await start();
    await screen.findByRole('button', { name: 'Nouveau carnet' });

    window.location.hash = '#/settings';
    expect(await screen.findByText('Appli dev · Serveur dev')).toBeTruthy();
  });

  // Answers `/api/meta` from the real server, with its build fields replaced as `edit` says.
  function serveMeta(edit: (meta: Record<string, unknown>) => void) {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await route(input, init);
      if (!String(input).endsWith('/api/meta')) return response;
      const meta = (await response.json()) as Record<string, unknown>;
      edit(meta);
      return new Response(JSON.stringify(meta), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
  }

  it('shows the commit and its date for a server built from a release archive', async () => {
    serveMeta((meta) => {
      meta.commit = '1f23e2a';
      meta.committedOn = '2026-12-22';
    });
    const alex = await t.register('alex');
    localStorage.setItem('memories.token', alex.token);
    await start();
    await screen.findByRole('button', { name: 'Nouveau carnet' });

    window.location.hash = '#/settings';
    expect(await screen.findByText('Appli dev · Serveur 1f23e2a (2026-12-22)')).toBeTruthy();
  });

  it('says the version is unknown for a server older than the commit field', async () => {
    serveMeta((meta) => {
      delete meta.commit;
      delete meta.committedOn;
    });
    const alex = await t.register('alex');
    localStorage.setItem('memories.token', alex.token);
    await start();
    await screen.findByRole('button', { name: 'Nouveau carnet' });

    window.location.hash = '#/settings';
    expect(await screen.findByText('Appli dev · Serveur version inconnue')).toBeTruthy();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });
});

describe('public links', () => {
  it('shares a memory through a temporary link, copies it, stops, and shares it with no end date', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    const memory = (await (
      await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
        token: alex.token,
        body: { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-05-02' },
      })
    ).json()) as { id: string };
    const stored = () =>
      t.ctx.db.prepare('SELECT created_at, expires_at FROM memory_shares WHERE memory_id = ?').get(memory.id) as
        | { created_at: number; expires_at: number | null }
        | undefined;
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    onTestFinished(() => {
      Reflect.deleteProperty(navigator, 'clipboard');
    });

    localStorage.setItem('memories.token', alex.token);
    window.location.hash = `#/m/${memory.id}`;
    await start();
    await screen.findByText('Premiers pas');
    await click('Partager publiquement');
    const temporary = (await field('Lien temporaire')) as HTMLInputElement;
    expect(temporary.checked).toBe(true);
    expect(((await field('Durée de validité')) as HTMLSelectElement).value).toBe('7');

    await click('Créer le lien public');
    const input = (await field('Lien public')) as HTMLInputElement;
    const token = /\/s\/([A-Za-z0-9_-]+)$/.exec(input.value)![1]!;
    expect(input.value).toBe(`${window.location.origin}/s/${token}`);
    const row = stored()!;
    expect(row.expires_at! - row.created_at).toBe(7 * 24 * 3600 * 1000);
    await screen.findByText(/^Valable jusqu'au /);
    expect((await t.app.request(`/s/${token}`)).status).toBe(200);

    await click('Partager le lien');
    await screen.findByRole('button', { name: 'Lien copié' });
    expect(writeText).toHaveBeenCalledWith(input.value);

    await click('Arrêter le partage');
    await screen.findByRole('button', { name: 'Créer le lien public' });
    expect((await t.app.request(`/s/${token}`)).status).toBe(404);

    fireEvent.click(await field('Lien temporaire'));
    expect(screen.queryByLabelText('Durée de validité')).toBeNull();
    await click('Créer le lien public');
    await screen.findByText("Sans date de fin : valable jusqu'à l'arrêt du partage.");
    expect(stored()!.expires_at).toBeNull();
  });
});

describe('notebook themes', () => {
  it('lets a member dress the notebook, in its look and its words, for every page of it only', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    for (const body of [
      { kind: 'milestone', title: 'Naissance', occurredOn: '2025-12-12' },
      { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-12-21' },
    ]) {
      await t.call('POST', `/api/notebooks/${nb.id}/memories`, { token: alex.token, body });
    }
    // Signing up with the invitation joins the notebook as a member.
    const invite = (await (await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })).json()) as { token: string };
    const sam = await t.register('sam', invite.token);
    const root = document.documentElement;
    onTestFinished(() => {
      delete root.dataset.theme;
    });

    // A member who does not own the notebook chooses its theme; the page takes it at once.
    localStorage.setItem('memories.token', sam.token);
    window.location.hash = `#/n/${nb.id}/settings`;
    await start();
    const arcade = await screen.findByRole('radio', { name: 'Succès débloqué' });
    expect(screen.getByRole('radio', { name: 'Papier' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(arcade);
    expect(root.dataset.theme).toBe('arcade');
    await waitFor(() => expect(t.ctx.db.prepare('SELECT theme FROM notebooks').get()).toEqual({ theme: 'arcade' }));
    expect(arcade.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByRole('radio', { name: 'Journal de bord' }));
    await waitFor(() => expect(t.ctx.db.prepare('SELECT theme FROM notebooks').get()).toEqual({ theme: 'mission' }));

    // The timeline speaks the theme's words: days counted from the first memory, its own kinds.
    await click('Retour');
    await screen.findByText('Premiers pas');
    expect(root.dataset.theme).toBe('mission');
    screen.getByText('J+374');
    screen.getByText('J+0');
    screen.getAllByText('Op. alex');
    screen.getByText('Journal · décembre 2026');
    screen.getByRole('button', { name: /Objectifs/ });

    // Outside the notebook, the app is back to paper.
    await click('Retour');
    await screen.findByRole('link', { name: /Lou/ });
    expect(root.dataset.theme).toBeUndefined();
  });

  it('saves rapid choices one at a time, the latest winning, and falls back to the saved theme on failure', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    const root = document.documentElement;
    onTestFinished(() => {
      delete root.dataset.theme;
    });
    // Theme saves wait for `release`, and the next ones fail while `failing` is set.
    const saves: string[] = [];
    let gate: Promise<void> = Promise.resolve();
    let release = () => {};
    const hold = () => {
      gate = new Promise((resolve) => (release = resolve));
    };
    let failing = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/theme')) return route(input, init);
      saves.push((JSON.parse(String(init!.body)) as { theme: string }).theme);
      await gate;
      if (failing > 0) {
        failing--;
        return new Response(JSON.stringify({ error: 'generic' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      return route(input, init);
    });
    const stored = () => (t.ctx.db.prepare('SELECT theme FROM notebooks').get() as { theme: string }).theme;
    const tile = (name: string) => screen.getByRole('radio', { name });
    const shown = () => document.querySelector('[role=radio][aria-checked=true] .theme-tile-name')?.textContent;
    const settle = () => waitFor(() => expect(document.querySelector('.theme-picker')).toBeTruthy()).then(() => new Promise((r) => setTimeout(r, 20)));

    localStorage.setItem('memories.token', alex.token);
    window.location.hash = `#/n/${nb.id}/settings`;
    await start();
    await screen.findByRole('radio', { name: 'Papier' });

    // Three quick choices while the first save is slow: the last one is shown,
    // the middle one is never sent, and the slow answer does not undo the last.
    hold();
    fireEvent.click(tile('Succès débloqué'));
    fireEvent.click(tile('Bulles'));
    fireEvent.click(tile('Journal de bord'));
    expect(shown()).toBe('Journal de bord');
    expect(root.dataset.theme).toBe('mission');
    release();
    await waitFor(() => expect(stored()).toBe('mission'));
    await settle();
    expect(saves).toEqual(['arcade', 'mission']);
    expect(shown()).toBe('Journal de bord');

    // A failed save shows the saved theme again, with the error.
    failing = 1;
    fireEvent.click(tile('Polaroid'));
    await screen.findByText("Quelque chose n'a pas fonctionné. Réessayez.");
    await waitFor(() => expect(shown()).toBe('Journal de bord'));
    expect(root.dataset.theme).toBe('mission');
    expect(stored()).toBe('mission');

    // A failure followed by a newer choice: the newer one is still saved.
    hold();
    failing = 1;
    fireEvent.click(tile('Carnet de route'));
    fireEvent.click(tile('Cahier'));
    release();
    await waitFor(() => expect(stored()).toBe('school'));
    await settle();
    expect(shown()).toBe('Cahier');
    expect(screen.queryByText("Quelque chose n'a pas fonctionné. Réessayez.")).toBeNull();

    // After a reload, the saved theme is the one shown.
    vi.resetModules();
    await start();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Cahier' }).getAttribute('aria-checked')).toBe('true'));
    expect(root.dataset.theme).toBe('school');
  });

  it('keeps a theme saved while a rename was under way', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    const root = document.documentElement;
    onTestFinished(() => {
      delete root.dataset.theme;
    });
    // The rename's answer, already produced with the paper theme, arrives only once released.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let renamed = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await route(input, init);
      if (init?.method === 'PATCH' && String(input).endsWith(`/notebooks/${nb.id}`)) {
        renamed = true;
        await held;
      }
      return response;
    });
    const stored = () => (t.ctx.db.prepare('SELECT name, theme FROM notebooks').get() as { name: string; theme: string });
    const shown = () => document.querySelector('[role=radio][aria-checked=true] .theme-tile-name')?.textContent;

    localStorage.setItem('memories.token', alex.token);
    window.location.hash = `#/n/${nb.id}/settings`;
    await start();
    const nameField = await screen.findByDisplayValue('Lou');
    fireEvent.change(nameField, { target: { value: 'Lou et Max' } });
    fireEvent.submit(nameField.closest('form')!);
    await waitFor(() => expect(renamed).toBe(true));
    expect(stored()).toEqual({ name: 'Lou et Max', theme: 'paper' });

    fireEvent.click(screen.getByRole('radio', { name: 'Journal de bord' }));
    await waitFor(() => expect(stored().theme).toBe('mission'));
    await new Promise((r) => setTimeout(r, 20));
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(shown()).toBe('Journal de bord');
    expect(root.dataset.theme).toBe('mission');

    vi.resetModules();
    await start();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Journal de bord' }).getAttribute('aria-checked')).toBe('true'));
    expect(root.dataset.theme).toBe('mission');
    expect(stored()).toEqual({ name: 'Lou et Max', theme: 'mission' });
  });

  it('opens a notebook from a server older than themes, or with a theme it does not know, in paper', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token: alex.token,
      body: { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-05-02' },
    });
    const root = document.documentElement;
    onTestFinished(() => {
      delete root.dataset.theme;
    });
    // The notebooks as the server answers them: first without the theme fields, then with a theme from the future.
    let theme: unknown;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await route(input, init);
      if (!res.ok || !/\/api\/notebooks(\/[^/?]+)?$/.test(new URL(String(input), 'http://x').pathname)) return res;
      const strip = (n: Record<string, unknown>) => {
        const { theme: _theme, firstOccurredOn: _first, ...rest } = n;
        return theme === undefined ? rest : { ...rest, theme };
      };
      const body = (await res.json()) as Record<string, unknown> | Record<string, unknown>[];
      return Response.json(Array.isArray(body) ? body.map(strip) : strip(body), { status: res.status });
    });

    localStorage.setItem('memories.token', alex.token);
    window.location.hash = '#/';
    await start();
    fireEvent.click(await screen.findByRole('link', { name: /Lou/ }));
    await screen.findByText('Premiers pas');
    expect(root.dataset.theme).toBeUndefined();

    theme = 'aurora';
    await click('Retour');
    fireEvent.click(await screen.findByRole('link', { name: /Lou/ }));
    await screen.findByText('Premiers pas');
    expect(root.dataset.theme).toBeUndefined();
  });
});
