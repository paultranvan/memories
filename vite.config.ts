import { existsSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The same build is served by the server (web) and embedded in the Android
// app (Capacitor). Relative asset paths work in both.
export default defineConfig({
  base: './',
  plugins: [react()],
  // Push notifications need the Firebase configuration in the Android project
  // (written by CI from a secret, never committed): without it the app must not
  // register, or Firebase would crash it.
  define: {
    'import.meta.env.VITE_PUSH_ENABLED': JSON.stringify(String(existsSync(new URL('android/app/google-services.json', import.meta.url)))),
  },
  build: { outDir: 'dist/web', emptyOutDir: true },
  server: {
    port: 5173,
    // A key starting with ^ is a regular expression: a plain '/s' would also catch '/src'.
    proxy: { '/api': 'http://127.0.0.1:3000', '^/s/': 'http://127.0.0.1:3000' },
  },
});
