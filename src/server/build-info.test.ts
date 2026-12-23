import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMeta } from '../shared/api';
import { BUILD_INFO, describeBuild, parseBuildInfo } from './build-info';
import { createTestApp, type TestApp } from './test-helpers';

const root = path.resolve(__dirname, '../..');
let dir: string | null = null;
let t: TestApp | null = null;

afterEach(() => {
  t?.close();
  t = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('build info', () => {
  it('reports dev in a checkout, through /api/meta too', async () => {
    expect(BUILD_INFO).toEqual({ commit: 'dev', committedOn: null });
    expect(describeBuild()).toBe('dev');
    t = createTestApp();
    const meta = (await (await t.call('GET', '/api/meta')).json()) as ServerMeta;
    expect(meta).toMatchObject({ name: 'memories', commit: 'dev', committedOn: null });
    expect(typeof meta.version).toBe('string');
  });

  it('reads a substituted commit and date', () => {
    expect(parseBuildInfo('1f23e2a', '2026-12-22')).toEqual({ commit: '1f23e2a', committedOn: '2026-12-22' });
    expect(describeBuild({ commit: '1f23e2a', committedOn: '2026-12-22' })).toBe('1f23e2a (2026-12-22)');
    expect(parseBuildInfo('1f23e2a', 'garbage')).toEqual({ commit: '1f23e2a', committedOn: null });
  });

  it('gets the commit from git archive alone', async () => {
    // A repository holding this checkout's .gitattributes and build-info.ts, archived as the deployer does.
    dir = mkdtempSync(path.join(tmpdir(), 'memories-archive-'));
    const repo = path.join(dir, 'repo');
    mkdirSync(path.join(repo, 'src/server'), { recursive: true });
    copyFileSync(path.join(root, '.gitattributes'), path.join(repo, '.gitattributes'));
    copyFileSync(path.join(root, 'src/server/build-info.ts'), path.join(repo, 'src/server/build-info.ts'));
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.org',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.org',
      GIT_AUTHOR_DATE: '2026-12-22T10:00:00Z',
      GIT_COMMITTER_DATE: '2026-12-22T10:00:00Z',
    };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'build info');
    const hash = git('rev-parse', '--short', 'HEAD').trim();

    const tar = execFileSync('git', ['archive', '--format=tar', 'HEAD', 'src/server/build-info.ts'], { cwd: repo, env });
    const archived = execFileSync('tar', ['-xO', '-f', '-'], { input: tar, encoding: 'utf8' });
    expect(archived).not.toContain('$Format:');
    expect(archived).toContain(`'${hash}'`);

    const file = path.join(dir, 'build-info.ts');
    writeFileSync(file, archived);
    const mod = (await import(file)) as typeof import('./build-info');
    expect(mod.BUILD_INFO).toEqual({ commit: hash, committedOn: '2026-12-22' });
    expect(mod.describeBuild()).toBe(`${hash} (2026-12-22)`);
  });
});
