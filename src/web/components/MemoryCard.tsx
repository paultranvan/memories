import { Link } from 'react-router';
import type { MemoryDTO, MemoryKind } from '../../shared/api';
import { useI18n } from '../i18n';
import { formatWeekday } from '../lib/dates';
import { missionDay, useActiveTheme, useThemeText } from '../lib/theme';
import { Icon } from './Icon';
import { AudioPlayer, PhotoGrid } from './Media';

export function KindBadge({ kind }: { kind: MemoryKind }) {
  const t = useThemeText();
  return (
    <span className={`kind-badge kind-${kind}`}>
      <Icon name={kind} size={14} /> {t(`kind.${kind}`)}
    </span>
  );
}

/** A memory in a timeline. `showDate` adds the day in the margin. */
export function MemoryCard({ memory, caption }: { memory: MemoryDTO; caption?: string }) {
  const { locale } = useI18n();
  const t = useThemeText();
  const { theme, startedOn } = useActiveTheme();
  // Videos are tiles of the grid, among the photos.
  const photos = memory.media.filter((m) => m.kind === 'photo' || m.kind === 'video');
  const audio = memory.media.filter((m) => m.kind === 'audio');
  // The mission theme counts days from the notebook's first memory.
  const day =
    theme === 'mission' && startedOn
      ? t('timeline.dayCount', { n: missionDay(startedOn, memory.occurredOn) })
      : Number(memory.occurredOn.slice(8));
  return (
    <article className={`memory kind-${memory.kind}`}>
      <div className="memory-day" aria-hidden="true">
        <span className="memory-day-number">{day}</span>
        <span className="memory-day-name">{formatWeekday(memory.occurredOn, locale)}</span>
      </div>
      <Link to={`/m/${memory.id}`} className="memory-card">
        <div className="memory-meta">
          <KindBadge kind={memory.kind} />
          {caption && <span className="memory-caption">{caption}</span>}
        </div>
        {memory.title && <h3 className="memory-title">{memory.title}</h3>}
        {memory.body && <p className={memory.kind === 'quote' ? 'memory-quote' : 'memory-body'}>{memory.body}</p>}
        <PhotoGrid photos={photos} />
        {audio.map((a) => (
          <AudioPlayer key={a.id} src={{ path: `/media/${a.id}/audio` }} durationMs={a.durationMs} />
        ))}
        <div className="memory-footer">
          {memory.tags.map((tag) => (
            <span key={tag} className="tag">
              {tag}
            </span>
          ))}
          <span className="memory-author">{t('memory.author', { name: memory.author.displayName })}</span>
        </div>
      </Link>
    </article>
  );
}
