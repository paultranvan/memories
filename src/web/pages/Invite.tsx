import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import type { InviteInfo } from '../../shared/api';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { ErrorNote, Spinner } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';
import { Login } from './Login';

/** Landing page of an invitation link: join with the current account, or sign in / sign up first. */
export function Invite() {
  const { token = '' } = useParams();
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.inviteInfo(token).then(setInfo, (err) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic')));
  }, [token, t]);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const { notebookId } = await api.acceptInvite(token);
      navigate(`/n/${notebookId}`, { replace: true });
    } catch (err) {
      setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));
      setBusy(false);
    }
  }

  if (error && !info) {
    return (
      <div className="login">
        <ErrorNote>{error}</ErrorNote>
        <button type="button" className="button button-soft" onClick={() => navigate('/', { replace: true })}>
          {t('common.home')}
        </button>
      </div>
    );
  }
  if (!info) return <Spinner />;

  const banner = (
    <div className="card invite-banner">
      <p>{t('invite.from', { name: info.inviterName })}</p>
      <h2>{info.notebookName}</h2>
    </div>
  );

  if (!user) {
    return (
      <div className="invite-page">
        {banner}
        {/* A new account joins the notebook while it is created; an existing one joins on the next screen. */}
        <Login inviteToken={token} onDone={(how) => how === 'register' && navigate('/', { replace: true })} />
      </div>
    );
  }
  return (
    <div className="login">
      {banner}
      {error && <ErrorNote>{error}</ErrorNote>}
      <button type="button" className="button button-primary button-block" onClick={accept} disabled={busy}>
        {t('invite.join')}
      </button>
      <button type="button" className="button button-ghost" onClick={() => navigate('/', { replace: true })}>
        {t('common.cancel')}
      </button>
    </div>
  );
}
