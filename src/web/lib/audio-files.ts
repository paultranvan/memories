// Audio files that come from other apps: voice notes from messaging apps
// often have no type (WhatsApp's .opus) or a generic one, and no known duration.

const TYPE_BY_EXT: Record<string, string> = {
  opus: 'audio/ogg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  webm: 'audio/webm',
  '3gp': 'audio/3gpp',
  amr: 'audio/amr',
  flac: 'audio/flac',
};

function typeFromName(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? undefined : TYPE_BY_EXT[name.slice(dot + 1).toLowerCase()];
}

const untyped = (type: string) => type === '' || type === 'application/octet-stream';

/** The file with a type taken from its extension when it came with none. */
export function withAudioType(file: File): File {
  if (!untyped(file.type)) return file;
  const type = typeFromName(file.name);
  return type ? new File([file], file.name, { type, lastModified: file.lastModified }) : file;
}

/** Whether a file is audio, by its type or, when untyped, by its extension. */
export function isAudioFile(file: File): boolean {
  if (untyped(file.type)) return typeFromName(file.name) !== undefined;
  return file.type.startsWith('audio/') || file.type === 'application/ogg';
}

/**
 * Reads the duration of an audio file in an off-screen element; undefined
 * when it cannot be read in time. Never rejects.
 */
export function probeAudioDuration(url: string, timeoutMs = 5000): Promise<number | undefined> {
  return new Promise((resolve) => {
    const audio = document.createElement('audio');
    let timer = 0;
    const done = (ms: number | undefined) => {
      window.clearTimeout(timer);
      audio.onloadedmetadata = audio.onerror = null;
      audio.removeAttribute('src');
      resolve(ms);
    };
    timer = window.setTimeout(() => done(undefined), timeoutMs);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : undefined);
    audio.onerror = () => done(undefined);
    audio.src = url;
  });
}
