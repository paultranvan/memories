/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Server address offered by default in the Android app. */
  readonly VITE_DEFAULT_SERVER?: string;
  /** 'true' when the Android project has a Firebase configuration: push notifications work. */
  readonly VITE_PUSH_ENABLED?: string;
}
