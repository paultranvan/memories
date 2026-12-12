#!/usr/bin/env node
// Fills a running server with invented data, to look at the app without
// typing anything: two accounts sharing a notebook, memories of every kind,
// drawn "photos" and a synthetic voice note.
//
//   node scripts/seed-demo.mjs [http://127.0.0.1:3000]
//
// The server must be empty (no account yet). Never run it against real data.
import sharp from 'sharp';

const base = (process.argv[2] ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
export const DEMO_ACCOUNTS = [
  { email: 'alex@example.test', password: 'demo-memories', displayName: 'Alex' },
  { email: 'sam@example.test', password: 'demo-memories', displayName: 'Sam' },
];

async function call(method, path, { token, body, form } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

/** A soft landscape drawn in SVG, standing in for a photo. */
async function picture(sky, sun, hill, portrait = false) {
  const [w, h] = portrait ? [1200, 1600] : [1600, 1200];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${sky[0]}"/><stop offset="1" stop-color="${sky[1]}"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${w * 0.7}" cy="${h * 0.32}" r="${w * 0.09}" fill="${sun}"/>
    <path d="M0 ${h * 0.72} Q ${w * 0.3} ${h * 0.5} ${w * 0.55} ${h * 0.7} T ${w} ${h * 0.62} V ${h} H 0 Z" fill="${hill[0]}"/>
    <path d="M0 ${h * 0.84} Q ${w * 0.4} ${h * 0.68} ${w} ${h * 0.86} V ${h} H 0 Z" fill="${hill[1]}"/>
  </svg>`;
  return new File([new Uint8Array(await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer())], 'photo.jpg', {
    type: 'image/jpeg',
  });
}

/** A few seconds of a gentle two-note chime, as a WAV file. */
function chime(seconds = 4) {
  const rate = 22050;
  const n = rate * seconds;
  const data = Buffer.alloc(44 + n * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + n * 2, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const note = t % 1 < 0.5 ? 523.25 : 659.25;
    const envelope = Math.exp(-4 * (t % 0.5));
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * note * t) * envelope * 9000), 44 + i * 2);
  }
  return { file: new File([new Uint8Array(data)], 'voice.wav', { type: 'audio/wav' }), durationMs: seconds * 1000 };
}

async function attach(token, memoryId, file, kind, durationMs) {
  const form = new FormData();
  form.set('file', file);
  form.set('kind', kind);
  if (durationMs) form.set('durationMs', String(durationMs));
  await call('POST', `/memories/${memoryId}/media`, { token, form });
}

const meta = await call('GET', '/meta');
if (meta.registration !== 'bootstrap') {
  console.error('This server already has accounts: refusing to add demo data to it.');
  process.exit(1);
}

const alex = await call('POST', '/auth/register', { body: { ...DEMO_ACCOUNTS[0], locale: 'fr' } });
const lou = await call('POST', '/notebooks', { token: alex.token, body: { name: 'Lou', emoji: '🧸' } });
const invite = await call('POST', `/notebooks/${lou.id}/invites`, { token: alex.token });
const sam = await call('POST', '/auth/register', { body: { ...DEMO_ACCOUNTS[1], locale: 'fr', inviteToken: invite.token } });
const bretagne = await call('POST', '/notebooks', { token: alex.token, body: { name: 'Été en Bretagne', emoji: '⛵' } });

const now = new Date();
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysAgo = (n) => iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n));
const yearsAgo = (n) => iso(new Date(now.getFullYear() - n, now.getMonth(), now.getDate()));

const dusk = [['#f7c59f', '#e8866a'], '#fff1d6', ['#8a5a6e', '#4b3a5a']];
const noon = [['#9fd3f7', '#e3f3ff'], '#fff7c2', ['#7fb77e', '#4d8a5b']];
const sea = [['#bfe3f2', '#f6f1e7'], '#ffffff', ['#3f8fb0', '#2a6a8c']];
const snow = [['#dfe9f3', '#ffffff'], '#fdf3c4', ['#c9d6e3', '#9db2c7']];

const memories = [
  { nb: lou, by: sam, kind: 'quote', on: daysAgo(2), body: '« Papa, la lune, elle nous suit ! »', title: 'En rentrant de chez Mamie', tags: ['Lou', 'Lune'], audio: true },
  { nb: lou, by: alex, kind: 'first_time', on: daysAgo(9), title: 'Première fois à vélo sans les petites roues', body: "Dans l'allée du parc, il a lâché ma main sans s'en rendre compte. Dix mètres, puis un grand cri de joie.", tags: ['Lou', 'Vélo'], photos: [noon, dusk] },
  { nb: lou, by: sam, kind: 'milestone', on: daysAgo(40), title: 'Un mètre tout rond', body: 'Mesuré contre la porte de la cuisine. Il a exigé un trait au feutre rouge.', tags: ['Lou'] },
  { nb: lou, by: alex, kind: 'quote', on: daysAgo(63), body: '« Quand je serai grand, je serai pompier et aussi boulanger le matin. »', tags: ['Lou'] },
  { nb: lou, by: sam, kind: 'moment', on: daysAgo(75), title: 'Cabane dans le salon', body: 'Tous les coussins du canapé y sont passés. On a dîné dedans, à la lampe de poche.', tags: ['Maison'], photos: [dusk, noon, sea] },
  { nb: lou, by: alex, kind: 'first_time', on: yearsAgo(1), title: 'Première neige', body: 'Il a regardé ses moufles pendant une minute entière, puis il a goûté.', tags: ['Lou', 'Hiver'], photos: [snow] },
  { nb: lou, by: sam, kind: 'first_time', on: yearsAgo(3), title: 'Premiers pas', body: 'Du canapé à la table basse, trois pas, les bras en avant. Nous étions là tous les deux.', tags: ['Lou'], photos: [noon] },
  { nb: bretagne, by: alex, kind: 'moment', on: daysAgo(130), title: 'Pêche à pied à marée basse', body: 'Deux crabes, un bigorneau et beaucoup de vase jusqu’aux genoux.', tags: ['Plage'], photos: [sea, noon, dusk, sea, snow] },
  { nb: bretagne, by: alex, kind: 'first_time', on: daysAgo(133), title: 'Premier bain de mer', body: 'Elle était à 17 degrés. Il a ri, puis il a couru vers la serviette.', tags: ['Plage', 'Lou'], photos: [sea] },
];

for (const m of memories) {
  const created = await call('POST', `/notebooks/${m.nb.id}/memories`, {
    token: m.by.token,
    body: { kind: m.kind, title: m.title ?? '', body: m.body ?? '', occurredOn: m.on, tags: m.tags ?? [] },
  });
  for (const [i, p] of (m.photos ?? []).entries()) await attach(m.by.token, created.id, await picture(...p, i % 2 === 1), 'photo');
  if (m.audio) {
    const { file, durationMs } = chime();
    await attach(m.by.token, created.id, file, 'audio', durationMs);
  }
}

console.log(`Seeded ${memories.length} memories in 2 notebooks on ${base}.`);
console.log(`Demo accounts: ${DEMO_ACCOUNTS.map((a) => a.email).join(', ')} (password in scripts/seed-demo.mjs).`);
