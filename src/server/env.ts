import { z } from 'zod';

// Public, fixed key used in development and in tests, so that such a setup
// needs no secret at all. NODE_ENV defaults to production, which refuses to
// start without APP_SECRET_KEY: forgetting NODE_ENV never falls back to it.
const DEV_SECRET_KEY = '6d656d6f726965732d6465762d6b65792d6e6f742d7365637265742d21212121';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATA_DIR: z.string().min(1).default('./data'),
  APP_SECRET_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters (openssl rand -hex 32)')
    .optional(),
  REGISTRATION: z.enum(['invite', 'open']).default('invite'),
  FIRST_ACCOUNT_EMAIL: z.string().trim().toLowerCase().pipe(z.email().max(200)).optional(),
  CORS_ORIGINS: z.string().default('https://localhost,capacitor://localhost'),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(500).default(50),
  IMMICH_ALLOW_PRIVATE_HOSTS: bool,
  FCM_SERVICE_ACCOUNT_FILE: z.string().min(1).optional(),
});

export interface Env {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;
  dataDir: string;
  secretKey: Buffer;
  registration: 'invite' | 'open';
  /** When set, the only email the first account of an empty server may use. */
  firstAccountEmail: string | null;
  corsOrigins: string[];
  maxUploadBytes: number;
  immichAllowPrivateHosts: boolean;
  /** Firebase service-account JSON used to send push notifications; null: push is off. */
  fcmServiceAccountFile: string | null;
}

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // An empty value in .env means "not set".
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  if (e.NODE_ENV === 'production' && !e.APP_SECRET_KEY) {
    throw new Error('Invalid environment:\n  APP_SECRET_KEY: required unless NODE_ENV is development or test');
  }
  return {
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    dataDir: e.DATA_DIR,
    secretKey: Buffer.from(e.APP_SECRET_KEY ?? DEV_SECRET_KEY, 'hex'),
    registration: e.REGISTRATION,
    firstAccountEmail: e.FIRST_ACCOUNT_EMAIL ?? null,
    corsOrigins: e.CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    maxUploadBytes: e.MAX_UPLOAD_MB * 1024 * 1024,
    immichAllowPrivateHosts: e.IMMICH_ALLOW_PRIVATE_HOSTS,
    fcmServiceAccountFile: e.FCM_SERVICE_ACCOUNT_FILE ?? null,
  };
}
