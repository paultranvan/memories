import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.paultranvan.memories',
  appName: 'Memories',
  webDir: 'dist/web',
  android: {
    backgroundColor: '#f6f1e7',
  },
  plugins: {
    // Also shows a notification that arrives while the app is open.
    PushNotifications: { presentationOptions: ['alert', 'sound'] },
  },
};

export default config;
