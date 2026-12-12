import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const envFile = path.join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const onVercel = Boolean(env.VERCEL);
const isProd = env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production';

// Sur Vercel le disque est éphémère et en lecture seule (sauf /tmp) : rien n'y est stocké durablement.
const dataDir = onVercel ? '/tmp/bibliotheque' : path.resolve(root, env.DATA_DIR || './data');
mkdirSync(dataDir, { recursive: true });

/**
 * Cherche une variable par son nom exact, puis par suffixe : l'intégration Supabase de Vercel
 * peut préfixer les noms (ex. STORAGE_POSTGRES_URL, SUPABASE_POSTGRES_URL).
 */
function pickEnv(exact: string[], suffixes: string[], avoid: RegExp = /$^/): string {
  for (const k of exact) if (env[k]) return env[k]!;
  for (const s of suffixes) {
    const key = Object.keys(env).find((k) => k.endsWith(s) && !avoid.test(k) && env[k]);
    if (key) return env[key]!;
  }
  return '';
}

function checkPgUrl(name: string, value: string): string {
  const v = value.trim();
  if (/\s/.test(v)) throw new Error(`${name} contient un retour à la ligne ou un espace : collez la chaîne de connexion sur une seule ligne, sans rien d'autre.`);
  if (v && !/^postgres(ql)?:\/\/[^\s]+$/.test(v)) throw new Error(`${name} doit commencer par postgresql:// (chaîne « Transaction pooler » de Supabase, port 6543).`);
  return v;
}

const databaseUrl = checkPgUrl('DATABASE_URL', pickEnv(['DATABASE_URL', 'POSTGRES_URL'], ['_DATABASE_URL', '_POSTGRES_URL'], /NON_POOLING|PRISMA/));
if (!databaseUrl) {
  // Diagnostic sans jamais afficher de valeur : uniquement les noms de variables présentes
  const seen = Object.keys(env).filter((k) => /POSTGRES|DATABASE|SUPABASE|SECRET_KEY|CRON/.test(k)).sort();
  throw new Error(
    'DATABASE_URL est introuvable (chaîne de connexion Postgres Supabase, voir .env.example).\n' +
      `Variables liées détectées : ${seen.length ? seen.join(', ') : 'aucune'}.\n` +
      (env.VERCEL ? `Environnement Vercel : ${env.VERCEL_ENV}. Vérifiez que la variable est cochée pour cet environnement puis redéployez.` : ''),
  );
}

function loadSecret(): Buffer {
  const fromEnv = (env.SECRET_KEY || '').trim();
  if (fromEnv) {
    if (!/^[0-9a-fA-F]{64}$/.test(fromEnv)) throw new Error('SECRET_KEY doit contenir exactement 64 caractères hexadécimaux.');
    return Buffer.from(fromEnv, 'hex');
  }
  if (isProd || onVercel) throw new Error('SECRET_KEY est obligatoire en production et sur Vercel (voir .env.example).');
  const file = path.join(dataDir, '.secret');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
}

const port = Number(env.PORT || 3000);
const baseUrl = (env.BASE_URL || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : `http://localhost:${port}`)).replace(/\/+$/, '');
if (isProd && !baseUrl.startsWith('https://')) throw new Error('En production, BASE_URL doit être en https://');

const httpsUrl = (name: string, v: string): string => {
  const s = v.trim().replace(/\/+$/, '');
  if (s && !/^https:\/\/[^\s"'<>]+$/.test(s) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s"'<>]*)?$/.test(s)) {
    throw new Error(`${name} doit être une adresse https://`);
  }
  return s;
};

// ---------------------------------------------------------------------------
// Stockage des fichiers : bucket PRIVÉ Supabase Storage (clé service_role, côté serveur uniquement)
// ---------------------------------------------------------------------------
const supabaseUrl = httpsUrl('SUPABASE_URL', pickEnv(['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'], ['_SUPABASE_URL']));
const serviceKey = pickEnv(['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY'], ['_SUPABASE_SERVICE_ROLE_KEY', '_SUPABASE_SECRET_KEY']).trim();
if (/^sb_publishable_/.test(serviceKey)) throw new Error('SUPABASE_SERVICE_ROLE_KEY : collez la clé secrète (service_role ou sb_secret_…), pas la clé publique.');
const bucket = env.SUPABASE_BUCKET || 'bibliotheque';
if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(bucket)) throw new Error('SUPABASE_BUCKET : lettres minuscules, chiffres, - et _ uniquement.');
// Hôte de stockage direct pour les gros envois (recommandé par Supabase) : https://<ref>.storage.supabase.co
const storageUrl = httpsUrl('SUPABASE_STORAGE_URL', env.SUPABASE_STORAGE_URL || (() => {
  const m = /^https:\/\/([a-z0-9]{10,40})\.supabase\.co$/.exec(supabaseUrl);
  return m ? `https://${m[1]}.storage.supabase.co` : supabaseUrl;
})());

const minutes = (v: string | undefined, def: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
};

export const config = {
  root,
  isProd,
  port,
  baseUrl,
  baseOrigin: new URL(baseUrl).origin,
  secureCookies: baseUrl.startsWith('https://'),
  onVercel,
  dataDir,
  databaseUrl,
  storage: {
    url: supabaseUrl,
    directUrl: storageUrl,
    serviceKey,
    bucket,
    localDir: path.join(dataDir, 'storage'),
    // Durée de validité des liens signés de lecture (vidéo/audio : une réunion entière) et d'ouverture
    mediaTtlSec: minutes(env.MEDIA_URL_MINUTES, 240, 10, 720) * 60,
    openTtlSec: minutes(env.OPEN_URL_MINUTES, 5, 1, 60) * 60,
  },
  // Connexion unique via le portail (facultatif) : projet Supabase du portail, clé PUBLIQUE uniquement
  portal: {
    url: httpsUrl('PORTAL_URL', env.PORTAL_URL || ''),
    supabaseUrl: httpsUrl('PORTAL_SUPABASE_URL', env.PORTAL_SUPABASE_URL || ''),
    supabaseKey: env.PORTAL_SUPABASE_KEY || '',
    appCode: env.PORTAL_APP_CODE || 'bibliotheque',
  },
  cronSecret: env.CRON_SECRET || '',
  secretKey: loadSecret(),
  sessionIdleMinutes: Number(env.SESSION_IDLE_MINUTES || 60),
  sessionAbsoluteHours: 12,
  trustProxy: env.TRUST_PROXY === '1' || onVercel,
  smtp: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT || 587),
    secure: env.SMTP_SECURE === '1',
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
  },
  mailFrom: env.MAIL_FROM || 'Bibliothèque <noreply@localhost>',
};

export const smtpEnabled = (): boolean => Boolean(config.smtp.host);
/** Stockage Supabase configuré (sinon : disque local, réservé au développement). */
export const storageRemote = (): boolean => Boolean(config.storage.url && config.storage.serviceKey);
/** Les fichiers peuvent-ils être stockés durablement ? (jamais sur le disque éphémère de Vercel) */
export const storageReady = (): boolean => storageRemote() || !config.onVercel;
/** Origines de stockage autorisées par la Content-Security-Policy (envoi et lecture directs). */
export const storageOrigins = (): string[] =>
  storageRemote() ? [...new Set([new URL(config.storage.url).origin, new URL(config.storage.directUrl).origin])] : [];
