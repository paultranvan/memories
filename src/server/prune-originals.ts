import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

// Uploaded photos used to be kept as received (`original.<ext>`) next to their
// preview and thumbnail. They no longer are, and nothing serves these files:
// this command reports what they take and, when asked, deletes them.
//
//   npm run media:prune              # report only
//   npm run media:prune -- --delete  # delete the originals, for good
//
// It reads DATA_DIR like the server does, and may run while the server is up.

export interface PruneReport {
  /** Photos that still have their original file. */
  photos: number;
  /** Bytes taken by these originals. */
  bytes: number;
  /** Photos left alone because their preview is missing: the original is their only copy. */
  skipped: number;
  deleted: boolean;
}

export function pruneOriginals(dataDir: string, remove: boolean): PruneReport {
  const mediaDir = path.join(dataDir, 'media');
  const db = new Database(path.join(dataDir, 'memories.db'), { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  const report: PruneReport = { photos: 0, bytes: 0, skipped: 0, deleted: remove };
  try {
    const rows = db.prepare("SELECT id FROM media WHERE kind = 'photo' AND source = 'upload'").all() as { id: string }[];
    const resize = db.prepare('UPDATE media SET bytes = ? WHERE id = ?');
    for (const { id } of rows) {
      const dir = path.join(mediaDir, id);
      if (!existsSync(dir)) continue;
      const originals = readdirSync(dir).filter((name) => name.startsWith('original.'));
      if (originals.length === 0) continue;
      const preview = path.join(dir, 'preview.webp');
      if (!existsSync(preview)) {
        report.skipped++;
        continue;
      }
      report.photos++;
      for (const name of originals) {
        const file = path.join(dir, name);
        report.bytes += statSync(file).size;
        if (remove) unlinkSync(file);
      }
      // The row recorded the size of the original; it now describes the preview.
      if (remove) resize.run(statSync(preview).size, id);
    }
  } finally {
    db.close();
  }
  return report;
}

function main(): void {
  const remove = process.argv.includes('--delete');
  const dataDir = path.resolve(process.env.DATA_DIR || './data');
  console.log(`Data folder: ${dataDir}`);
  const report = pruneOriginals(dataDir, remove);
  const size = `${(report.bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (report.skipped > 0) console.log(`${report.skipped} photo(s) without preview left untouched.`);
  if (report.photos === 0) console.log('No original left to delete.');
  else if (remove) console.log(`Deleted the originals of ${report.photos} photo(s): ${size} freed.`);
  else console.log(`${report.photos} photo(s) still have their original: ${size}. Nothing was deleted; run again with --delete to remove them.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
