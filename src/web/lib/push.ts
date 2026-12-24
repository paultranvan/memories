// Push notifications in the Android app: this device's FCM token is given to
// the server, which tells it when another member adds a memory. Nothing
// happens in a browser, nor in an app built without a Firebase configuration
// (android/app/google-services.json), where registering would crash it.
//
// The registration's progress is kept as a small observable state, shown in
// Settings, since a release build has no console to read.

import type { PluginListenerHandle } from '@capacitor/core';
import type { Locale, MemoryAddedPushData } from '../../shared/api';
import { api, ApiError, isNative } from '../api';

const TOKEN_KEY = 'memories.pushToken';
/** Must match PUSH_CHANNEL_ID on the server (src/server/push.ts). */
const CHANNEL_ID = 'memories';

export const pushAvailable = isNative && import.meta.env.VITE_PUSH_ENABLED === 'true';

type Plugin = (typeof import('@capacitor/push-notifications'))['PushNotifications'];
export type PushPlugin = Pick<
  Plugin,
  'checkPermissions' | 'requestPermissions' | 'register' | 'unregister' | 'createChannel' | 'addListener'
>;

// A Capacitor plugin is a Proxy that answers every property, `then` included,
// with a native method. Resolving a promise (or returning from an async
// function) with the plugin itself makes the promise call `plugin.then(...)`,
// a native method that does not exist and never calls back: the promise never
// settles. So the module is resolved, and the plugin read from it afterwards.
export const loadPush = (): Promise<{ PushNotifications: PushPlugin }> => import('@capacitor/push-notifications');

export type PushState =
  /** A browser, or an app built without Firebase configuration. */
  | { kind: 'unavailable' }
  | { kind: 'denied' }
  | { kind: 'prompt' }
  | { kind: 'registering' }
  /** `at`: when the server last accepted this device's token (ms since epoch). */
  | { kind: 'registered'; at: number }
  /** `plugin`: the native registration failed; `api`: the server refused (reason is its error code). */
  | { kind: 'error'; source: 'plugin' | 'api'; reason: string };

export function storedPushToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function storeToken(value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(TOKEN_KEY);
    else localStorage.setItem(TOKEN_KEY, value);
  } catch {
    // Not remembered: the next registration gives it again.
  }
}

const shortReason = (value: unknown): string => {
  const text = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  return text.trim().slice(0, 200) || 'unknown';
};

export interface PushDeps {
  available: boolean;
  /** Resolves the module, never the plugin itself (see `loadPush`). */
  load: () => Promise<{ PushNotifications: PushPlugin }>;
  api: Pick<typeof api, 'registerPushToken' | 'unregisterPushToken'>;
  now?: () => number;
}

export type PushController = ReturnType<typeof createPushController>;

/** The registration logic, apart from the real plugin so that tests can stand in for it. */
export function createPushController(deps: PushDeps) {
  const now = deps.now ?? Date.now;
  const initial = (): PushState => (deps.available ? { kind: 'registering' } : { kind: 'unavailable' });
  let state = initial();
  const subscribers = new Set<() => void>();
  let locale: Locale = 'fr';
  let channelName = '';
  let started = false;
  let listeners: PluginListenerHandle[] = [];
  let running: Promise<void> | null = null;

  function set(next: PushState): void {
    state = next;
    for (const fn of subscribers) fn();
  }

  async function sendToken(value: string): Promise<void> {
    storeToken(value);
    try {
      await deps.api.registerPushToken({ token: value, platform: 'android', locale });
      if (started) set({ kind: 'registered', at: now() });
    } catch (err) {
      if (started) set({ kind: 'error', source: 'api', reason: err instanceof ApiError ? err.code : 'generic' });
    }
  }

  /**
   * `ask`: may show the permission prompt (sign-in, "Try again"); never on a
   * mere return to the foreground. `force`: registers again even when already
   * registered (the language changed, or the user asked).
   */
  async function run(ask: boolean, force: boolean): Promise<void> {
    if (!deps.available || !started) return;
    try {
      const push = (await deps.load()).PushNotifications;
      let permission = await push.checkPermissions();
      const prompt = permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale';
      if (prompt && ask) permission = await push.requestPermissions();
      if (permission.receive === 'denied') return set({ kind: 'denied' });
      if (permission.receive !== 'granted') return set({ kind: 'prompt' });
      if (!force && state.kind === 'registered') return;
      set({ kind: 'registering' });
      if (listeners.length === 0) {
        listeners = await Promise.all([
          // Also fired when FCM replaces the token: the server always has the latest.
          push.addListener('registration', ({ value }) => void sendToken(value)),
          push.addListener('registrationError', (err) => {
            if (started) set({ kind: 'error', source: 'plugin', reason: shortReason(err.error) });
          }),
        ]);
      }
      await push.createChannel({ id: CHANNEL_ID, name: channelName, importance: 4 });
      await push.register();
    } catch (err) {
      set({ kind: 'error', source: 'plugin', reason: shortReason(err) });
    }
  }

  function attempt(ask: boolean, force: boolean): Promise<void> {
    // One registration at a time; a forced one runs after the current one.
    if (running && !force) return running;
    const next = (running ?? Promise.resolve()).then(() => run(ask, force));
    const tracked = next.finally(() => {
      if (running === tracked) running = null;
    });
    running = tracked;
    return tracked;
  }

  // Back in the foreground: a permission granted in Android's settings
  // meanwhile takes effect without restarting the app. In Capacitor 9 the
  // core bridge fires no `resume` event on `document` (only its Cordova
  // layer does), so the page's visibility is what is followed; `resume` is
  // listened to as well, in case it is fired.
  const onResume = () => void attempt(false, false);
  const onVisibility = () => {
    if (document.visibilityState === 'visible') onResume();
  };

  return {
    getState: (): PushState => state,

    subscribe(fn: () => void): () => void {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },

    /** After sign-in, and whenever the language changes. */
    start(userLocale: Locale, userChannelName: string): Promise<void> {
      if (!deps.available) return Promise.resolve();
      locale = userLocale;
      channelName = userChannelName;
      if (!started) {
        started = true;
        document.addEventListener('resume', onResume);
        document.addEventListener('visibilitychange', onVisibility);
      }
      return attempt(true, true);
    },

    /** "Try again" in Settings. */
    retry(): Promise<void> {
      return attempt(true, true);
    },

    /** Back in the foreground (also called by the listeners above). */
    resume(): Promise<void> {
      return attempt(false, false);
    },

    /**
     * At sign-out: the server forgets this device (while the session still
     * works, when it does), then the device drops its token, so that a token
     * left behind on the server is refused by FCM and removed at the next send.
     */
    async stop(withServer: boolean): Promise<void> {
      if (!deps.available) return;
      started = false;
      document.removeEventListener('resume', onResume);
      document.removeEventListener('visibilitychange', onVisibility);
      set(initial());
      const token = storedPushToken();
      storeToken(null);
      if (withServer && token) {
        try {
          await deps.api.unregisterPushToken(token);
        } catch {
          // The device unregisters below whatever the server says.
        }
      }
      try {
        const push = (await deps.load()).PushNotifications;
        await Promise.all(listeners.map((l) => l.remove()));
        listeners = [];
        await push.unregister();
      } catch (err) {
        console.warn('push unregister failed', err);
      }
    },
  };
}

export const push = createPushController({ available: pushAvailable, load: loadPush, api });

export const startPush = (userLocale: Locale, channelName: string) => push.start(userLocale, channelName);
export const stopPush = (withServer: boolean) => push.stop(withServer);

/** Opens the memory of a tapped notification. Installed once, at launch, signed in or not. */
export async function listenToNotificationTaps(): Promise<void> {
  if (!pushAvailable) return;
  const { PushNotifications } = await import('@capacitor/push-notifications');
  await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
    const data = action.notification.data as Partial<MemoryAddedPushData> | undefined;
    if (typeof data?.memoryId === 'string' && /^[0-9a-f-]{36}$/.test(data.memoryId)) {
      window.location.hash = `#/m/${data.memoryId}`;
    }
  });
}
