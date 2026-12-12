import postgres from 'postgres';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.ts';

/**
 * Accès PostgreSQL (Supabase). Les requêtes s'écrivent avec des « ? » positionnels,
 * convertis en $1, $2… Toutes les fonctions sont asynchrones.
 */
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(config.databaseUrl);

export const sql = postgres(config.databaseUrl, {
  prepare: false,                       // compatible avec le pooler Supabase (mode transaction)
  max: Number(process.env.DATABASE_POOL_MAX) || (process.env.VERCEL ? 3 : 10),
  idle_timeout: 20,
  connect_timeout: 15,
  ssl: local ? false : 'require',
  onnotice: () => {},
  types: {
    // bigint / numeric (COUNT, SUM, identifiants) -> nombre JavaScript
    num: { to: 1700, from: [20, 1700], serialize: (x: number) => String(x), parse: (x: string) => Number(x) },
  },
});

export type Param = string | number | boolean | null | undefined;
type Store = { tx?: postgres.TransactionSql; user?: string };
const ctx = new AsyncLocalStorage<Store>();

/** Exécute fn dans un contexte de requête (utilisateur courant pour l'historique). */
export const withContext = <T>(fn: () => T): T => ctx.run({}, fn);
export function setContextUser(label: string | undefined): void {
  const s = ctx.getStore();
  if (s) s.user = label;
}

const cache = new Map<string, string>();
/** Convertit les « ? » (hors chaînes littérales) en paramètres $n. */
export function toPg(q: string): string {
  let out = cache.get(q);
  if (out !== undefined) return out;
  let n = 0;
  let inStr = false;
  out = '';
  for (const ch of q) {
    if (ch === "'") inStr = !inStr;
    out += ch === '?' && !inStr ? `$${++n}` : ch;
  }
  if (cache.size < 2000) cache.set(q, out);
  return out;
}

const norm = (params: Param[]) =>
  params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p)) as postgres.ParameterOrJSON<never>[];

async function exec(q: string, params: Param[]): Promise<postgres.RowList<postgres.Row[]>> {
  const store = ctx.getStore();
  const text = toPg(q);
  const p = norm(params);
  if (store?.tx) return store.tx.unsafe(text, p);
  if (store?.user && /^\s*(insert|update|delete)/i.test(q)) {
    // Écriture hors transaction : on renseigne l'utilisateur pour la table data_history
    return sql.begin(async (t) => {
      await t`select set_config('app.user', ${store.user!}, true)`;
      return t.unsafe(text, p);
    }) as Promise<postgres.RowList<postgres.Row[]>>;
  }
  return sql.unsafe(text, p);
}

export async function all<T = Record<string, any>>(q: string, ...params: Param[]): Promise<T[]> {
  return [...(await exec(q, params))] as T[];
}

export async function get<T = Record<string, any>>(q: string, ...params: Param[]): Promise<T | undefined> {
  return (await exec(q, params))[0] as T | undefined;
}

export async function run(q: string, ...params: Param[]): Promise<{ changes: number; id: number }> {
  const isInsert = /^\s*insert/i.test(q) && !/returning/i.test(q);
  const rows = await exec(isInsert ? `${q} RETURNING *` : q, params);
  return { changes: rows.count, id: Number((rows[0] as { id?: number } | undefined)?.id ?? 0) };
}

export async function scalar<T = number>(q: string, ...params: Param[]): Promise<T> {
  const row = (await exec(q, params))[0];
  return (row ? Object.values(row)[0] : null) as T;
}

/** Transaction (imbriquable via SAVEPOINT). */
export async function tx<T>(fn: () => Promise<T>): Promise<T> {
  const store = ctx.getStore() ?? {};
  if (store.tx) return store.tx.savepoint(() => ctx.run({ ...store }, fn)) as Promise<T>;
  return sql.begin(async (t) => {
    if (store.user) await t`select set_config('app.user', ${store.user}, true)`;
    return ctx.run({ ...store, tx: t }, fn);
  }) as Promise<T>;
}

// ---------------------------------------------------------------------------
// Paramètres (cache rechargé à chaque requête : plusieurs instances sur Vercel)
// ---------------------------------------------------------------------------
export const DEFAULT_SETTINGS: Record<string, string> = {
  org_name: 'Grande Bibliothèque',
  org_tagline: 'Réunions, replays et documents',
  org_color: '#4f46e5',
  org_email: '',
  portal_url: '',
  welcome_title: 'Bienvenue dans la bibliothèque',
  welcome_message: 'Retrouvez ici les replays des réunions, les enregistrements, les comptes rendus et les notes auxquels vous avez accès.',
  // 'all' : tout le monde · 'staff' : administrateurs et bibliothécaires · 'none' : facultative
  enforce_2fa: 'staff',
  max_upload_mb: '2048',
  trash_days: '30',
};

let current: Record<string, string> = { ...DEFAULT_SETTINGS };

export async function loadSettings(): Promise<void> {
  const rows = await all<{ key: string; value: string }>('SELECT key, value FROM settings');
  current = { ...DEFAULT_SETTINGS, ...Object.fromEntries(rows.map((r) => [r.key, r.value])) };
}

export const setting = (key: string): string => current[key] ?? DEFAULT_SETTINGS[key] ?? '';
export const settings = (): Record<string, string> => ({ ...current });

export async function setSetting(key: string, value: string): Promise<void> {
  await run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
  current[key] = value;
}
