import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { LOCALES, type Locale } from '../../shared/api';
import { en } from './en';
import { fr, type MessageKey } from './fr';

const DICTIONARIES: Record<Locale, Record<MessageKey, string>> = { fr, en };
const STORAGE_KEY = 'memories.locale';

export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

interface I18n {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Translate;
  /** Picks `<key>.one` or `<key>.other` from the number, and fills `{n}`. */
  tn: (key: PluralKey, n: number) => string;
}

type PluralKey = MessageKey extends infer K ? (K extends `${infer Base}.one` ? Base : never) : never;

function isLocale(value: unknown): value is Locale {
  return (LOCALES as readonly unknown[]).includes(value);
}

function deviceLocale(): Locale {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    // No storage: fall back to the device language.
  }
  if (isLocale(stored)) return stored;
  for (const tag of navigator.languages ?? [navigator.language]) {
    const short = tag.slice(0, 2).toLowerCase();
    if (isLocale(short)) return short;
  }
  return 'en';
}

const Context = createContext<I18n | null>(null);

export function I18nProvider({ preferred, children }: { preferred: Locale | null; children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => preferred ?? deviceLocale());

  // The account's language wins once it is known.
  useEffect(() => {
    if (preferred) setLocaleState(preferred);
  }, [preferred]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Not remembered on this device, that is all.
    }
  }, []);

  const value = useMemo<I18n>(() => {
    const dict = DICTIONARIES[locale];
    const t: Translate = (key, params) => {
      let text = dict[key] ?? fr[key] ?? key;
      if (params) for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
      return text;
    };
    const rules = new Intl.PluralRules(locale);
    return {
      locale,
      setLocale,
      t,
      tn: (key, n) => t(`${key}.${rules.select(n) === 'one' ? 'one' : 'other'}` as MessageKey, { n }),
    };
  }, [locale, setLocale]);

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useI18n(): I18n {
  const value = useContext(Context);
  if (!value) throw new Error('useI18n outside I18nProvider');
  return value;
}

/** Message for an API error code, with a generic fallback. */
export function errorMessage(t: Translate, code: string): string {
  const key = `error.${code}` as MessageKey;
  return key in fr ? t(key) : t('error.generic');
}
