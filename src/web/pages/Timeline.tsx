import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigationType, useParams } from 'react-router';
import { MEMORY_KINDS, type MemoryDTO, type MemoryKind, type NotebookDetail } from '../../shared/api';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { MemoryCard } from '../components/MemoryCard';
import { ErrorNote, Page, Spinner } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';
import { formatMonth } from '../lib/dates';
import { useNotebookTheme, useThemeText } from '../lib/theme';

interface Filters {
  kind: MemoryKind | '';
  tag: string;
  q: string;
}

// What the timeline showed when it was left, so that coming back from a memory
// lands at the same place. Any change made on this device drops it.
interface Snapshot {
  notebookId: string;
  filters: Filters;
  items: MemoryDTO[];
  nextCursor: string | null;
  scrollY: number;
}
let snapshot: Snapshot | null = null;

export function invalidateTimeline(): void {
  snapshot = null;
}

const NO_FILTERS: Filters = { kind: '', tag: '', q: '' };

export function Timeline() {
  const { id = '' } = useParams();
  const { t, locale } = useI18n();
  const tt = useThemeText();
  // Only a step back in history restores the list; opening the notebook afresh reloads it.
  const cameBack = useNavigationType() === 'POP';
  const restored = cameBack && snapshot?.notebookId === id ? snapshot : null;
  const [notebook, setNotebook] = useState<NotebookDetail | null>(null);
  const [filters, setFilters] = useState<Filters>(restored?.filters ?? NO_FILTERS);
  const [search, setSearch] = useState(restored?.filters.q ?? '');
  const [items, setItems] = useState<MemoryDTO[] | null>(restored?.items ?? null);
  const [nextCursor, setNextCursor] = useState<string | null>(restored?.nextCursor ?? null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const skipFirstLoad = useRef(!!restored);
  const sentinel = useRef<HTMLDivElement | null>(null);
  useNotebookTheme(id, notebook);

  useEffect(() => {
    api.notebook(id).then(setNotebook, (err) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic')));
  }, [id, t]);

  // Remember the list and the scroll position for the way back.
  useLayoutEffect(() => {
    if (restored) window.scrollTo(0, restored.scrollY);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!items) return;
    snapshot = { notebookId: id, filters, items, nextCursor, scrollY: window.scrollY };
    const onScroll = () => {
      if (snapshot) snapshot.scrollY = window.scrollY;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [id, filters, items, nextCursor]);

  async function load(cursor?: string) {
    const req = ++request.current;
    if (cursor) setLoadingMore(true);
    try {
      const page = await api.memories(id, { ...filters, cursor });
      if (req !== request.current) return;
      setItems((prev) => (cursor && prev ? [...prev, ...page.items] : page.items));
      setNextCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      if (req !== request.current) return;
      setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));
    } finally {
      if (req === request.current) setLoadingMore(false);
    }
  }

  // Fetch what other members added meanwhile, keeping the current list on screen.
  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        load(),
        api.notebook(id).then(setNotebook, (err) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'))),
      ]);
      window.scrollTo(0, 0);
    } finally {
      setRefreshing(false);
    }
  }

  useEffect(() => {
    if (skipFirstLoad.current) {
      skipFirstLoad.current = false;
      return;
    }
    setItems(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, filters]);

  // Search as the user types, after a short pause.
  useEffect(() => {
    const q = search.trim();
    if (q === filters.q) return;
    const timer = window.setTimeout(() => setFilters((f) => ({ ...f, q })), 300);
    return () => window.clearTimeout(timer);
  }, [search, filters.q]);

  // Load the next page when the end of the list comes into view.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !nextCursor || loadingMore || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(
      (entries) => entries.some((e) => e.isIntersecting) && void load(nextCursor),
      { rootMargin: '400px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextCursor, loadingMore, filters]);

  const filtered = filters.kind !== '' || filters.tag !== '' || filters.q !== '';
  const months: { month: string; memories: MemoryDTO[] }[] = [];
  for (const m of items ?? []) {
    const month = m.occurredOn.slice(0, 7);
    const last = months.at(-1);
    if (last?.month === month) last.memories.push(m);
    else months.push({ month, memories: [m] });
  }

  return (
    <Page
      title={notebook ? `${notebook.emoji ? `${notebook.emoji} ` : ''}${notebook.name}` : ''}
      back="/"
      actions={
        <>
          <button
            type="button"
            className="icon-button"
            aria-label={t('timeline.refresh')}
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <Icon name="refresh" />
          </button>
          <Link to={`/n/${id}/settings`} className="icon-button" aria-label={t('notebook.settings')}>
            <Icon name="users" />
          </Link>
        </>
      }
    >
      <div className="filters">
        <label className="search">
          <Icon name="search" size={18} />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('timeline.search')}
            aria-label={t('timeline.search')}
          />
        </label>
        <div className="chips" role="group" aria-label={t('timeline.kinds')}>
          <button
            type="button"
            className={`chip ${filters.kind === '' ? 'is-active' : ''}`}
            onClick={() => setFilters((f) => ({ ...f, kind: '' }))}
          >
            {t('timeline.all')}
          </button>
          {MEMORY_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`chip kind-${kind} ${filters.kind === kind ? 'is-active' : ''}`}
              onClick={() => setFilters((f) => ({ ...f, kind: f.kind === kind ? '' : kind }))}
            >
              <Icon name={kind} size={14} /> {tt(`kinds.${kind}`)}
              {notebook && notebook.kinds[kind] > 0 && <span className="chip-count">{notebook.kinds[kind]}</span>}
            </button>
          ))}
        </div>
        {notebook && notebook.tags.length > 0 && (
          <div className="chips" role="group" aria-label={t('memory.tags')}>
            {notebook.tags.slice(0, 20).map(({ tag }) => {
              const active = filters.tag.toLowerCase() === tag.toLowerCase();
              return (
                <button
                  key={tag}
                  type="button"
                  className={`chip chip-tag ${active ? 'is-active' : ''}`}
                  onClick={() => setFilters((f) => ({ ...f, tag: active ? '' : tag }))}
                >
                  {tag}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {!items && !error && <Spinner />}
      {items?.length === 0 && (
        <div className="empty">
          <p>{filtered ? t('timeline.noMatch') : t('timeline.empty')}</p>
          {filtered && (
            <button
              type="button"
              className="button button-soft"
              onClick={() => {
                setSearch('');
                setFilters(NO_FILTERS);
              }}
            >
              {t('timeline.clearFilters')}
            </button>
          )}
        </div>
      )}

      <div className="timeline">
        {months.map(({ month, memories }) => (
          <section key={month} className="timeline-month">
            <h2 className="month-title">
              {tt('timeline.month', { month: formatMonth(month, locale), number: Number(month.slice(5)) })}
            </h2>
            {memories.map((m) => (
              <MemoryCard key={m.id} memory={m} />
            ))}
          </section>
        ))}
      </div>
      <div ref={sentinel} />
      {loadingMore && <Spinner />}

      <Link to={`/n/${id}/new`} className="fab" aria-label={t('memory.new')}>
        <Icon name="plus" size={28} />
      </Link>
    </Page>
  );
}
