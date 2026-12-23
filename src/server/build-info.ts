/**
 * The commit the server was built from.
 *
 * The server is deployed from `git archive <sha>`, without a `.git` directory.
 * `.gitattributes` marks this file `export-subst`, so `git archive` replaces
 * the two `$Format:…$` placeholders below with the short hash and the commit
 * date (see gitattributes(5)). In a checkout (development, tests, CI) they
 * stay as they are, and the server reports `dev`.
 */
export interface BuildInfo {
  /** Short commit hash, or `dev` when not built from an archive. */
  commit: string;
  /** Commit date, `YYYY-MM-DD`, or null when not built from an archive. */
  committedOn: string | null;
}

const ARCHIVED_COMMIT = '$Format:%h$';
const ARCHIVED_DATE = '$Format:%cs$';

export function parseBuildInfo(commit: string, date: string): BuildInfo {
  if (!/^[0-9a-f]{4,40}$/.test(commit)) return { commit: 'dev', committedOn: null };
  return { commit, committedOn: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null };
}

export const BUILD_INFO: BuildInfo = parseBuildInfo(ARCHIVED_COMMIT, ARCHIVED_DATE);

/** E.g. `1f23e2a (2026-12-22)`, or `dev`. */
export function describeBuild(info: BuildInfo = BUILD_INFO): string {
  return info.committedOn ? `${info.commit} (${info.committedOn})` : info.commit;
}
