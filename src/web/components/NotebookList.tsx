import { Link } from 'react-router';
import type { NotebookSummary } from '../../shared/api';
import { useI18n } from '../i18n';
import { formatShortDate } from '../lib/dates';
import { Icon } from './Icon';
import { AuthedImage } from './Media';

/** The notebook cards of the home page; each one leads to `linkTo(id)` (the timeline by default). */
export function NotebookList({
  notebooks,
  linkTo = (id) => `/n/${id}`,
}: {
  notebooks: NotebookSummary[];
  linkTo?: (id: string) => string;
}) {
  const { tn, locale } = useI18n();
  return (
    <div className="notebook-list">
      {notebooks.map((nb) => (
        <Link key={nb.id} to={linkTo(nb.id)} className="notebook-card">
          <div className="notebook-cover">
            {nb.coverMediaId ? (
              <AuthedImage path={`/media/${nb.coverMediaId}/thumb`} />
            ) : (
              <span className="notebook-emoji">{nb.emoji || <Icon name="book" size={28} />}</span>
            )}
          </div>
          <div className="notebook-info">
            <h3>
              {nb.coverMediaId && nb.emoji ? `${nb.emoji} ` : ''}
              {nb.name}
            </h3>
            <p>
              {tn('home.memories', nb.memoryCount)}
              {nb.memberCount > 1 && ` · ${tn('home.members', nb.memberCount)}`}
            </p>
            {nb.lastOccurredOn && <p className="notebook-last">{formatShortDate(nb.lastOccurredOn, locale)}</p>}
          </div>
        </Link>
      ))}
    </div>
  );
}
