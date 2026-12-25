// Draws the app's icon, a box of old photos, and writes every image derived
// from it: the web icon and the Android launcher, notification and splash
// images. The generated files are committed; change the drawing here and run
// `npm run icons`, never edit the outputs by hand.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const res = join(root, 'android/app/src/main/res');

const PAPER = '#f6f1e7';
const RIM = '#5e2716';
const BOX = '#b9502f';
const PRINT = '#fffdf8';
const PRINT_EDGE = '#e2d9c8';
const HEART = '#fffdf8';

// The drawing, in its own units. Its bounding box is centred on CENTRE and
// reaches REACH units from it at the box's corners.
const CENTRE = [256, 270];
const REACH = 205;
// Half the width of the bounding box, the larger of its two half sides.
const HALF_SIDE = 146;

const RIM_RECT = { x: 130, y: 254, width: 252, height: 22, rx: 8 };
const PRINT_FRAME = { x: -56, y: -66, width: 112, height: 132, rx: 8 };
const PRINT_EDGE_WIDTH = 4;
const PRINT_PICTURE = { x: -44, y: -54, width: 88, height: 84, rx: 4 };
// Left to right, back to front: a quote, a milestone, a moment.
const PRINTS = [
  { x: 188, y: 214, angle: -14, color: '#2f6a8c' },
  { x: 258, y: 196, angle: 3, color: '#4d7a3c' },
  { x: 326, y: 220, angle: 15, color: '#7c5fa0' },
];
const BOX_FRONT = { x: 110, y: 264, width: 292, height: 150, rx: 18 };
const HEART_PATH =
  'M0 40C-35 15-55-5-55-25C-55-45-38-55-25-55C-12-55-3-47 0-38C3-47 12-55 25-55C38-55 55-45 55-25C55-5 35 15 0 40Z';
const HEART_TRANSFORM = 'translate(256 340) scale(.56)';

const SQUARE_RADIUS = 112;

const rect = (r, attrs) =>
  `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="${r.rx}" ${attrs}/>`;
const printTransform = (p) => `translate(${p.x} ${p.y}) rotate(${p.angle})`;
// Places the drawing on the 512 canvas so that it reaches `reach` units from
// the canvas centre.
const placement = (scale) =>
  `translate(256 256) scale(${+scale.toFixed(6)}) translate(${-CENTRE[0]} ${-CENTRE[1]})`;

function colourDrawing() {
  return [
    rect(RIM_RECT, `fill="${RIM}"`),
    ...PRINTS.map((p) =>
      [
        `<g transform="${printTransform(p)}">`,
        `  ${rect(PRINT_FRAME, `fill="${PRINT}" stroke="${PRINT_EDGE}" stroke-width="${PRINT_EDGE_WIDTH}"`)}`,
        `  ${rect(PRINT_PICTURE, `fill="${p.color}"`)}`,
        `</g>`,
      ].join('\n'),
    ),
    rect(BOX_FRONT, `fill="${BOX}"`),
    `<path d="${HEART_PATH}" fill="${HEART}" transform="${HEART_TRANSFORM}"/>`,
  ].join('\n');
}

// The same shapes as one-colour layers in a mask: white keeps, black cuts.
// Each shape first cuts a gap of `gap` units around itself out of the shapes
// behind it, so overlapping shapes stay distinct.
function silhouetteMask({ gap, pictures }) {
  const frameEdge = PRINT_EDGE_WIDTH / 2;
  const outer = {
    x: PRINT_FRAME.x - frameEdge,
    y: PRINT_FRAME.y - frameEdge,
    width: PRINT_FRAME.width + 2 * frameEdge,
    height: PRINT_FRAME.height + 2 * frameEdge,
    rx: PRINT_FRAME.rx + frameEdge,
  };
  const cut = `fill="black" stroke="black" stroke-width="${2 * gap}" stroke-linejoin="round"`;
  return [
    rect(RIM_RECT, 'fill="white"'),
    ...PRINTS.map((p) =>
      [
        `<g transform="${printTransform(p)}">`,
        rect(outer, cut),
        rect(outer, 'fill="white"'),
        pictures ? rect(PRINT_PICTURE, 'fill="black"') : '',
        `</g>`,
      ].join(''),
    ),
    rect(BOX_FRONT, cut),
    rect(BOX_FRONT, 'fill="white"'),
    `<path d="${HEART_PATH}" fill="black" transform="${HEART_TRANSFORM}"/>`,
  ].join('\n');
}

const svg = (body, size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"${size ? ` width="${size}" height="${size}"` : ''}>\n${body}\n</svg>\n`;

const indent = (text, spaces) =>
  text
    .split('\n')
    .map((line) => ' '.repeat(spaces) + line)
    .join('\n');

// The full icon: the drawing on a paper background, square or round.
function fullIcon({ shape = 'square', reach = 226 } = {}) {
  const background =
    shape === 'round'
      ? `<circle cx="256" cy="256" r="256" fill="${PAPER}"/>`
      : `<rect width="512" height="512" rx="${SQUARE_RADIUS}" fill="${PAPER}"/>`;
  return [
    background,
    `<g transform="${placement(reach / REACH)}">`,
    indent(colourDrawing(), 2),
    `</g>`,
  ].join('\n');
}

// An adaptive-icon foreground: the drawing alone on transparent, inside the
// circle of 66/108 that launcher masks may keep (reach 156 of 256).
const FOREGROUND_REACH = 156;
const foreground = () =>
  `<g transform="${placement(FOREGROUND_REACH / REACH)}">\n${indent(colourDrawing(), 2)}\n</g>`;

function silhouette({ scale, gap, pictures }) {
  return [
    `<mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">`,
    `<g transform="${placement(scale)}">`,
    silhouetteMask({ gap, pictures }),
    `</g>`,
    `</mask>`,
    `<rect width="512" height="512" fill="white" mask="url(#m)"/>`,
  ].join('\n');
}

// Themed icons (Android 13+): same placement as the foreground.
const monochrome = () =>
  silhouette({ scale: FOREGROUND_REACH / REACH, gap: 7, pictures: true });
// Status-bar icon: fills the canvas but for a small margin; solid prints so
// that it still reads at 24 px.
const NOTIFICATION_MARGIN = 22;
const notification = () =>
  silhouette({
    scale: (256 - NOTIFICATION_MARGIN) / HALF_SIDE,
    gap: 12,
    pictures: false,
  });

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

async function png(path, body, size) {
  await mkdir(dirname(path), { recursive: true });
  const data = await sharp(Buffer.from(svg(body, size)))
    .png({ compressionLevel: 9 })
    .toBuffer();
  await writeFile(path, data);
}

// Existing splash images, kept at their pixel sizes.
const SPLASHES = {
  drawable: [480, 320],
  'drawable-land-mdpi': [480, 320],
  'drawable-land-hdpi': [800, 480],
  'drawable-land-xhdpi': [1280, 720],
  'drawable-land-xxhdpi': [1600, 960],
  'drawable-land-xxxhdpi': [1920, 1280],
  'drawable-port-mdpi': [320, 480],
  'drawable-port-hdpi': [480, 800],
  'drawable-port-xhdpi': [720, 1280],
  'drawable-port-xxhdpi': [960, 1600],
  'drawable-port-xxxhdpi': [1280, 1920],
};
const SPLASH_ICON_SHARE = 0.4;

async function splash(path, width, height) {
  const size = Math.round(Math.min(width, height) * SPLASH_ICON_SHARE);
  const icon = await sharp(Buffer.from(svg(fullIcon(), size))).png().toBuffer();
  const data = await sharp({
    create: { width, height, channels: 3, background: PAPER },
  })
    .composite([{ input: icon, left: Math.round((width - size) / 2), top: Math.round((height - size) / 2) }])
    .png({ compressionLevel: 9 })
    .toBuffer();
  await writeFile(path, data);
}

await writeFile(join(root, 'public/icon.svg'), svg(fullIcon()));

for (const [density, scale] of Object.entries(DENSITIES)) {
  const mipmap = join(res, `mipmap-${density}`);
  await png(join(mipmap, 'ic_launcher.png'), fullIcon(), 48 * scale);
  await png(join(mipmap, 'ic_launcher_round.png'), fullIcon({ shape: 'round', reach: 210 }), 48 * scale);
  await png(join(mipmap, 'ic_launcher_foreground.png'), foreground(), 108 * scale);
  await png(join(mipmap, 'ic_launcher_monochrome.png'), monochrome(), 108 * scale);
  await png(join(res, `drawable-${density}`, 'ic_stat_memories.png'), notification(), 24 * scale);
}

for (const [folder, [width, height]] of Object.entries(SPLASHES)) {
  await splash(join(res, folder, 'splash.png'), width, height);
}
