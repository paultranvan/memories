import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

interface Props {
  title: ReactNode;
  /** Where the back arrow leads; omit on a top-level page. */
  back?: string | (() => void);
  actions?: ReactNode;
  children: ReactNode;
}

export function Page({ title, back, actions, children }: Props) {
  const navigate = useNavigate();
  const { t } = useI18n();
  return (
    <div className="page">
      <header className="topbar">
        <div className="topbar-inner">
          {back !== undefined && (
            <button
              type="button"
              className="icon-button"
              aria-label={t('common.back')}
              onClick={() => (typeof back === 'string' ? navigate(back) : back())}
            >
              <Icon name="back" />
            </button>
          )}
          <h1 className="topbar-title">{title}</h1>
          <div className="topbar-actions">{actions}</div>
        </div>
      </header>
      <main className="content">{children}</main>
    </div>
  );
}

export function Spinner() {
  return <div className="spinner" role="status" aria-label="…" />;
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <p className="error-note" role="alert">
      {children}
    </p>
  );
}
