import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The same build is served by the server (web) and embedded in the Android
// app (Capacitor). Relative asset paths work in both.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: { outDir: 'dist/web', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:3000' },
  },
});
