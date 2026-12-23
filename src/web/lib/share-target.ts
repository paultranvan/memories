// Audio files shared from other apps to the Android app (WhatsApp → Share →
// Memories). The native ShareTargetPlugin (android/app/src/main/java/…)
// passes content:// addresses, which the WebView reads through Capacitor's
// local server. The files wait here, in memory, until a notebook is chosen
// on /share and the memory form takes them.

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { isNative } from '../api';
import { isAudioFile, withAudioType } from './audio-files';

interface SharedItem {
  uri: string;
  name?: string;
  type?: string;
}

interface ShareTargetPlugin {
  addListener(event: 'shared', handler: (data: { files: SharedItem[] }) => void): Promise<PluginListenerHandle>;
}

let pending: File[] = [];
const subscribers = new Set<() => void>();

function set(files: File[]): void {
  pending = files;
  for (const notify of subscribers) notify();
}

/** The files shared and not used yet (the same array until they change). */
export function sharedFiles(): File[] {
  return pending;
}

export function subscribeToSharedFiles(notify: () => void): () => void {
  subscribers.add(notify);
  return () => void subscribers.delete(notify);
}

/** Hands the shared files over, once: the next call returns none. */
export function takeSharedFiles(): File[] {
  const files = pending;
  if (files.length > 0) set([]);
  return files;
}

export function dropSharedFiles(): void {
  set([]);
}

/** Keeps the audio files among those shared and opens /share; does nothing when none is audio. */
export function receiveSharedFiles(files: File[]): void {
  const audio = files.filter(isAudioFile).map(withAudioType);
  if (audio.length === 0) return;
  set([...pending, ...audio]);
  window.location.hash = '#/share';
}

async function fetchShared(item: SharedItem): Promise<File | null> {
  try {
    const res = await fetch(Capacitor.convertFileSrc(item.uri));
    if (!res.ok) return null;
    const blob = await res.blob();
    const name = item.name || item.uri.split('/').pop() || 'audio';
    return new File([blob], name, { type: item.type || blob.type || '' });
  } catch {
    return null;
  }
}

/** Listens to shares in the Android app. Installed once, at launch, signed in or not. */
export async function listenToShares(): Promise<void> {
  if (!isNative) return;
  try {
    const plugin = registerPlugin<ShareTargetPlugin>('ShareTarget');
    await plugin.addListener('shared', ({ files }) => {
      void Promise.all((files ?? []).map(fetchShared)).then((got) =>
        receiveSharedFiles(got.filter((f): f is File => f !== null)),
      );
    });
  } catch (err) {
    console.warn('share target unavailable', err);
  }
}
