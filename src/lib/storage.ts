import { mkdirSync, openSync, readSync, closeSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { config, storageRemote } from '../config.ts';
import { hmac, safeEqual } from './security.ts';

/**
 * Stockage des fichiers.
 *  - Production : bucket PRIVÉ Supabase Storage. Les fichiers ne transitent jamais par le serveur
 *    (Vercel limite les requêtes à 4,5 Mo) : le navigateur les envoie directement à Supabase avec
 *    un jeton d'envoi signé, valable pour un seul chemin, délivré après contrôle des droits.
 *    La lecture se fait par des liens signés de courte durée. La clé service_role reste sur le serveur.
 *  - Développement : disque local (data/storage), mêmes règles, liens signés par HMAC.
 */
export class StorageError extends Error {
  status = 502;
}

const KEY_RE = /^items\/\d{1,15}\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/;
const checkKey = (key: string): string => {
  if (!KEY_RE.test(key)) throw new StorageError('Chemin de stockage invalide.');
  return key;
};

const api = (p: string) => `${config.storage.url}/storage/v1${p}`;
function headers(extra: Record<string, string> = {}): Record<string, string> {
  const k = config.storage.serviceKey;
  // Nouvelles clés secrètes (sb_secret_…) : en-tête apikey seul ; ancienne clé service_role (JWT) : les deux
  return { apikey: k, ...(k.startsWith('sb_') ? {} : { Authorization: `Bearer ${k}` }), ...extra };
}

async function call(p: string, init: RequestInit & { timeout?: number } = {}): Promise<Response> {
  try {
    return await fetch(api(p), { ...init, headers: headers((init.headers ?? {}) as Record<string, string>), signal: AbortSignal.timeout(init.timeout ?? 15_000) });
  } catch (e) {
    throw new StorageError(`Stockage injoignable : ${(e as Error).message}`);
  }
}

async function fail(res: Response, what: string): Promise<never> {
  const text = (await res.text().catch(() => '')).slice(0, 300);
  throw new StorageError(`Stockage : ${what} impossible (${res.status}${text ? ` ${text}` : ''})`);
}

// ---------------------------------------------------------------------------
// Bucket : créé privé s'il n'existe pas, et rendu privé s'il était public
// ---------------------------------------------------------------------------
let bucketOk = false;
export async function ensureBucket(): Promise<'ok' | 'created' | 'secured' | 'local'> {
  if (!storageRemote()) {
    mkdirSync(config.storage.localDir, { recursive: true });
    return 'local';
  }
  if (bucketOk) return 'ok';
  const b = config.storage.bucket;
  const res = await call(`/bucket/${b}`);
  if (res.ok) {
    const info = (await res.json()) as { public?: boolean };
    if (info.public) {
      const up = await call(`/bucket/${b}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b, name: b, public: false }) });
      if (!up.ok) await fail(up, 'la mise en privé du bucket');
      bucketOk = true;
      return 'secured';
    }
    bucketOk = true;
    return 'ok';
  }
  if (![400, 404].includes(res.status)) await fail(res, 'la vérification du bucket');
  const created = await call('/bucket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b, name: b, public: false }) });
  if (!created.ok && created.status !== 409) await fail(created, 'la création du bucket');
  bucketOk = true;
  return 'created';
}

// ---------------------------------------------------------------------------
// Envoi direct depuis le navigateur
// ---------------------------------------------------------------------------
export type UploadTicket =
  | { mode: 'supabase'; putUrl: string; tusEndpoint: string; token: string; bucket: string; objectName: string; contentType: string }
  | { mode: 'local'; putUrl: string; contentType: string };

/** Jeton d'envoi signé pour UN chemin (valable 2 h côté Supabase). */
export async function createUploadTicket(key: string, contentType: string, fileId: number): Promise<UploadTicket> {
  checkKey(key);
  if (!storageRemote()) {
    const exp = Math.floor(Date.now() / 1000) + 2 * 3600;
    return { mode: 'local', putUrl: `/stockage-local/envoi/${fileId}?exp=${exp}&sig=${localSig('put', String(fileId), exp)}`, contentType };
  }
  await ensureBucket();
  const b = config.storage.bucket;
  // x-upsert : le chemin est aléatoire et propre à ce fichier ; un nouvel essai après coupure peut donc l'écraser
  const res = await call(`/object/upload/sign/${b}/${key}`, { method: 'POST', headers: { 'x-upsert': 'true' } });
  if (!res.ok) await fail(res, "la préparation de l'envoi");
  const data = (await res.json()) as { url?: string; token?: string };
  const token = data.token || (data.url ? new URL(api(data.url)).searchParams.get('token') : '') || '';
  if (!token) throw new StorageError('Stockage : jeton d’envoi absent de la réponse.');
  return {
    mode: 'supabase',
    putUrl: `${api(`/object/upload/sign/${b}/${key}`)}?token=${encodeURIComponent(token)}`,
    tusEndpoint: `${config.storage.directUrl}/storage/v1/upload/resumable/sign`,
    token,
    bucket: b,
    objectName: key,
    contentType,
  };
}

/**
 * Taille réelle et premiers octets de l'objet stocké (vérification après envoi).
 * Une seule requête partielle (Range) : jamais de téléchargement complet.
 */
export async function readHead(key: string, bytes = 1024): Promise<{ size: number; head: Buffer } | null> {
  checkKey(key);
  if (!storageRemote()) {
    const file = localPath(key);
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return null;
    }
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(bytes, size));
      readSync(fd, buf, 0, buf.length, 0);
      return { size, head: buf };
    } finally {
      closeSync(fd);
    }
  }
  const res = await call(`/object/${config.storage.bucket}/${key}`, { headers: { Range: `bytes=0-${bytes - 1}` }, timeout: 20_000 });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) await fail(res, 'la lecture du fichier');
  const range = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
  const size = range ? Number(range[1]) : Number(res.headers.get('content-length') || 0);
  // Lecture limitée aux premiers octets, même si le serveur ignore l'en-tête Range
  const chunks: Buffer[] = [];
  let got = 0;
  const reader = res.body?.getReader();
  if (reader) {
    while (got < bytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(Buffer.from(value));
      got += value.length;
    }
    await reader.cancel().catch(() => {});
  }
  return { size, head: Buffer.concat(chunks).subarray(0, bytes) };
}

/** Lien signé de lecture (inline) ou de téléchargement (downloadName). */
export async function signedReadUrl(key: string, ttlSec: number, downloadName?: string): Promise<string> {
  checkKey(key);
  if (!storageRemote()) {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const dl = downloadName ? `&dl=${encodeURIComponent(downloadName)}` : '';
    return `/stockage-local/lecture/${key}?exp=${exp}&sig=${localSig('get', key + (downloadName ?? ''), exp)}${dl}`;
  }
  const res = await call(`/object/sign/${config.storage.bucket}/${key}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: ttlSec }),
  });
  if (!res.ok) await fail(res, 'la création du lien de lecture');
  const data = (await res.json()) as { signedURL?: string; signedUrl?: string };
  const rel = data.signedURL || data.signedUrl;
  if (!rel) throw new StorageError('Stockage : lien signé absent de la réponse.');
  const url = rel.startsWith('http') ? rel : api(rel);
  return downloadName ? `${url}${url.includes('?') ? '&' : '?'}download=${encodeURIComponent(downloadName)}` : url;
}

/** Efface des objets (par lots de 100). Un objet déjà absent n'est pas une erreur. */
export async function deleteObjects(keys: string[]): Promise<void> {
  const valid = keys.filter((k) => KEY_RE.test(k));
  if (!valid.length) return;
  if (!storageRemote()) {
    for (const k of valid) rmSync(localPath(k), { force: true });
    return;
  }
  for (let i = 0; i < valid.length; i += 100) {
    const res = await call(`/object/${config.storage.bucket}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: valid.slice(i, i + 100) }), timeout: 30_000,
    });
    if (!res.ok && res.status !== 404) await fail(res, 'la suppression');
  }
}

// ---------------------------------------------------------------------------
// Disque local (développement)
// ---------------------------------------------------------------------------
export function localPath(key: string): string {
  return path.join(config.storage.localDir, ...checkKey(key).split('/'));
}

export const localSig = (action: 'put' | 'get', subject: string, exp: number): string => hmac(`local-storage:${action}:${subject}:${exp}`);

export function verifyLocalSig(action: 'put' | 'get', subject: string, exp: unknown, sig: unknown): boolean {
  const e = Number(exp);
  if (!Number.isInteger(e) || e < Date.now() / 1000 || typeof sig !== 'string') return false;
  return safeEqual(sig, localSig(action, subject, e));
}
