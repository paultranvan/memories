// Push notifications in the Android app: this device's FCM token is given to
// the server, which tells it when another member adds a memory. Nothing
// happens in a browser, nor in an app built without a Firebase configuration
// (android/app/google-services.json), where registering would crash it.

import type { PluginListenerHandle } from '@capacitor/core';
import type { Locale, MemoryAddedPushData } from '../../shared/api';
import { api, isNative } from '../api';

const TOKEN_KEY = 'memories.pushToken';
/** Must match PUSH_CHANNEL_ID on the server (src/server/push.ts). */
const CHANNEL_ID = 'memories';

export const pushAvailable = isNative && import.meta.env.VITE_PUSH_ENABLED === 'true';

type Plugin = (typeof import('@capacitor/push-notifications'))['PushNotifications'];
let plugin: Promise<Plugin> | null = null;
const load = () => (plugin ??= import('@capacitor/push-notifications').then((m) => m.PushNotifications));

let locale: Locale = 'fr';
let listeners: PluginListenerHandle[] = [];

function storedToken(): string | null {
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

/** Opens the memory of a tapped notification. Installed once, at launch, signed in or not. */
export async function listenToNotificationTaps(): Promise<void> {
  if (!pushAvailable) return;
  const push = await load();
  await push.addListener('pushNotificationActionPerformed', (action) => {
    const data = action.notification.data as Partial<MemoryAddedPushData> | undefined;
    if (typeof data?.memoryId === 'string' && /^[0-9a-f-]{36}$/.test(data.memoryId)) {
      window.location.hash = `#/m/${data.memoryId}`;
    }
  });
}

/**
 * After sign-in, and whenever the language changes: asks for the permission
 * (Android 13 and later), registers the device and gives the token to the
 * server with the language its notifications are written in.
 */
export async function startPush(userLocale: Locale, channelName: string): Promise<void> {
  if (!pushAvailable) return;
  locale = userLocale;
  try {
    const push = await load();
    let permission = await push.checkPermissions();
    if (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale') {
      permission = await push.requestPermissions();
    }
    if (permission.receive !== 'granted') return;
    if (listeners.length === 0) {
      listeners = await Promise.all([
        // Also fired when FCM replaces the token: the server always has the latest.
        push.addListener('registration', ({ value }) => {
          storeToken(value);
          api.registerPushToken({ token: value, platform: 'android', locale }).catch(() => {
            // Retried at the next launch.
          });
        }),
        push.addListener('registrationError', (err) => console.warn('push registration failed', err.error)),
      ]);
    }
    await push.createChannel({ id: CHANNEL_ID, name: channelName, importance: 4 });
    await push.register();
  } catch (err) {
    console.warn('push unavailable', err);
  }
}

/**
 * At sign-out: the server forgets this device (while the session still
 * works, when it does), then the device drops its token, so that a token
 * left behind on the server is refused by FCM and removed at the next send.
 */
export async function stopPush(withServer: boolean): Promise<void> {
  if (!pushAvailable) return;
  const token = storedToken();
  storeToken(null);
  if (withServer && token) {
    try {
      await api.unregisterPushToken(token);
    } catch {
      // The device unregisters below whatever the server says.
    }
  }
  try {
    const push = await load();
    await Promise.all(listeners.map((l) => l.remove()));
    listeners = [];
    await push.unregister();
  } catch (err) {
    console.warn('push unregister failed', err);
  }
}
