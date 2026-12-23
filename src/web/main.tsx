import '@fontsource-variable/fraunces/wght.css';
import '@fontsource-variable/fraunces/wght-italic.css';
import './styles.css';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, Outlet, Route, Routes } from 'react-router';
import { AuthProvider, useAuth } from './auth';
import { ErrorNote, Spinner } from './components/Page';
import { I18nProvider, useI18n } from './i18n';
import { listenToNotificationTaps, startPush } from './lib/push';
import { listenToShares } from './lib/share-target';
import { Home } from './pages/Home';
import { Invite } from './pages/Invite';
import { Login } from './pages/Login';
import { MemoryDetail } from './pages/MemoryDetail';
import { MemoryEditor } from './pages/MemoryEditor';
import { NotebookSettings } from './pages/NotebookSettings';
import { Settings } from './pages/Settings';
import { Share } from './pages/Share';
import { Timeline } from './pages/Timeline';

function RequireAuth() {
  const { user } = useAuth();
  return user ? <Outlet /> : <Navigate to="/login" replace />;
}

function Offline() {
  const { t } = useI18n();
  const { retry } = useAuth();
  return (
    <div className="login">
      <ErrorNote>{t('error.network')}</ErrorNote>
      <button type="button" className="button button-soft" onClick={retry}>
        {t('common.retry')}
      </button>
    </div>
  );
}

/** Registers the Android app for push notifications once signed in, in the interface's language. */
function PushRegistration() {
  const { user } = useAuth();
  const { locale, t } = useI18n();
  const channelName = t('push.channel');
  useEffect(() => {
    if (user) void startPush(locale, channelName);
  }, [user?.id, locale, channelName]);
  return null;
}

function App() {
  const { status, user } = useAuth();
  return (
    <I18nProvider preferred={user?.locale ?? null}>
      <PushRegistration />
      {status === 'loading' ? (
        <Spinner />
      ) : status === 'offline' ? (
        <Offline />
      ) : (
        <Routes>
          <Route path="/login" element={user ? <Navigate to="/" replace /> : <Login />} />
          <Route path="/invite/:token" element={<Invite />} />
          <Route element={<RequireAuth />}>
            <Route path="/" element={<Home />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/share" element={<Share />} />
            <Route path="/n/:id" element={<Timeline />} />
            <Route path="/n/:id/new" element={<MemoryEditor mode="create" />} />
            <Route path="/n/:id/settings" element={<NotebookSettings />} />
            <Route path="/m/:id" element={<MemoryDetail />} />
            <Route path="/m/:id/edit" element={<MemoryEditor mode="edit" />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      )}
    </I18nProvider>
  );
}

// Exported so that the tests can unmount the app between two cases.
void listenToNotificationTaps();
void listenToShares();

export const root = createRoot(document.getElementById('root')!);
root.render(
  <StrictMode>
    <AuthProvider>
      <HashRouter>
        <App />
      </HashRouter>
    </AuthProvider>
  </StrictMode>,
);
