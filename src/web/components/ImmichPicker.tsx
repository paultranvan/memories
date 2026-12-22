import { useEffect, useRef, useState } from 'react';
import type { ImmichAsset, ImmichPerson } from '../../shared/api';
import { api, ApiError } from '../api';
import { errorMessage, useI18n } from '../i18n';
import { addDays, formatDuration, formatShortDate, parseIsoDate } from '../lib/dates';
import { Icon, PlayIcon } from './Icon';
import { AuthedImage } from './Media';
import { ErrorNote, Spinner } from './Page';

interface Props {
  /** Date of the memory: the picker opens on the photos taken around it. */
  date: string;
  /** Assets already chosen for this memory. */
  selected: string[];
  onClose: () => void;
  onPick: (assets: ImmichAsset[]) => void;
}

type Range = 'day' | 'week' | 'all';

/** Start and end instants of a range around a calendar day, in the device's time zone. */
function bounds(date: string, range: Range): { takenAfter?: string; takenBefore?: string } {
  if (range === 'all') return {};
  const pad = range === 'day' ? 0 : 3;
  return {
    takenAfter: parseIsoDate(addDays(date, -pad)).toISOString(),
    takenBefore: parseIsoDate(addDays(date, pad + 1)).toISOString(),
  };
}

export function ImmichPicker({ date, selected, onClose, onPick }: Props) {
  const { t, locale } = useI18n();
  const [range, setRange] = useState<Range>('day');
  const [personId, setPersonId] = useState('');
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [people, setPeople] = useState<ImmichPerson[]>([]);
  const [assets, setAssets] = useState<ImmichAsset[]>([]);
  const [nextPage, setNextPage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Map<string, ImmichAsset>>(new Map());
  const request = useRef(0);

  useEffect(() => {
    api.immichPeople().then(setPeople, () => setPeople([]));
  }, []);

  async function load(cursor?: string) {
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.immichSearch({
        ...bounds(date, range),
        personId: personId || undefined,
        query: submitted || undefined,
        cursor,
      });
      if (id !== request.current) return;
      setAssets((prev) => (cursor ? [...prev, ...res.items] : res.items));
      setNextPage(res.nextPage);
    } catch (err) {
      if (id !== request.current) return;
      setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  useEffect(() => {
    setAssets([]);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, personId, submitted, date]);

  function toggle(asset: ImmichAsset) {
    setChosen((prev) => {
      const next = new Map(prev);
      if (next.has(asset.id)) next.delete(asset.id);
      else next.set(asset.id, asset);
      return next;
    });
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={t('immich.pickerTitle')} onClick={(e) => e.stopPropagation()}>
        <header className="sheet-header">
          <h2>{t('immich.pickerTitle')}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label={t('common.close')}>
            <Icon name="close" />
          </button>
        </header>

        <div className="picker-filters">
          <div className="segmented" role="group">
            {(['day', 'week', 'all'] as const).map((r) => (
              <button key={r} type="button" className={range === r ? 'is-active' : ''} onClick={() => setRange(r)}>
                {r === 'day' ? formatShortDate(date, locale) : t(`immich.range.${r}`)}
              </button>
            ))}
          </div>
          {people.length > 0 && (
            <select value={personId} onChange={(e) => setPersonId(e.target.value)} aria-label={t('immich.person')}>
              <option value="">{t('immich.everyone')}</option>
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <form
            className="picker-search"
            onSubmit={(e) => {
              e.preventDefault();
              setSubmitted(query.trim());
            }}
          >
            <input
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (!e.target.value) setSubmitted('');
              }}
              placeholder={t('immich.searchPlaceholder')}
              enterKeyHint="search"
            />
          </form>
        </div>

        <div className="sheet-body">
          {error && <ErrorNote>{error}</ErrorNote>}
          {!error && !loading && assets.length === 0 && <p className="empty">{t('immich.noPhotos')}</p>}
          <div className="picker-grid">
            {assets.map((asset) => {
              const already = selected.includes(asset.id);
              const picked = chosen.has(asset.id);
              return (
                <button
                  key={asset.id}
                  type="button"
                  className={`picker-tile ${picked ? 'is-picked' : ''}`}
                  disabled={already}
                  aria-pressed={picked}
                  aria-label={asset.kind === 'video' ? t('video.label') : undefined}
                  onClick={() => toggle(asset)}
                >
                  <AuthedImage path={`/immich/assets/${asset.id}/thumbnail`} />
                  {asset.kind === 'video' && <ImmichVideoBadge durationMs={asset.durationMs} />}
                  {(picked || already) && (
                    <span className="picker-check">
                      <Icon name="check" size={16} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {loading && <Spinner />}
          {!loading && nextPage && (
            <button type="button" className="button button-soft button-block" onClick={() => load(nextPage)}>
              {t('common.more')}
            </button>
          )}
        </div>

        <footer className="sheet-footer">
          <button
            type="button"
            className="button button-primary button-block"
            disabled={chosen.size === 0}
            onClick={() => onPick([...chosen.values()])}
          >
            {chosen.size === 0 ? t('immich.pickNone') : t('immich.add', { n: chosen.size })}
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Marks a video among photos: a play sign and, when known, its length. */
export function ImmichVideoBadge({ durationMs }: { durationMs: number | null }) {
  return (
    <span className="video-badge" aria-hidden="true">
      <PlayIcon playing={false} />
      {durationMs !== null && <span>{formatDuration(durationMs)}</span>}
    </span>
  );
}
