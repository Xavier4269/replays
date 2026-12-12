import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.ts';
import { get, loadSettings, run, scalar, setContextUser, setting } from '../db/index.ts';
import { loadAccess, type Access } from '../services/access.ts';
import { sqlNow } from './format.ts';
import { hmac, randomToken, safeEqual, sha256 } from './security.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type Role = 'admin' | 'bibliothecaire' | 'membre';
export type UserStatus = 'pending' | 'active' | 'suspended';

export interface User {
  id: number;
  email: string;
  name: string;
  role: Role;
  status: UserStatus;
  avatar_color: string | null;
  totp_enabled: number;
  totp_secret_enc: string | null;
  totp_last_step: number;
  last_seen_at: string | null;
}

export const USER_COLUMNS = 'id, email, name, role, status, avatar_color, totp_enabled, totp_secret_enc, totp_last_step, last_seen_at';

interface SessionRow {
  id: string;
  user_id: number;
  csrf: string;
  mfa_pending: number;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: User;
      sessionId?: string;
      mfaPending?: boolean;
      csrfToken: string;
      clientIp: string;
      /** Droits de l'utilisateur sur l'arborescence (calculés à chaque requête). */
      lib?: Access;
    }
  }
}

export const ROLE_LABELS: Record<Role, string> = {
  admin: 'Administrateur',
  bibliothecaire: 'Bibliothécaire',
  membre: 'Membre',
};

export const ROLE_HINTS: Record<Role, string> = {
  admin: 'Tous les droits : bibliothèque, utilisateurs, paramètres et journaux.',
  bibliothecaire: 'Gère toute la bibliothèque, les droits d’accès et les groupes ; invite des membres.',
  membre: 'Accède uniquement aux dossiers qui lui sont ouverts.',
};

export type Perm = 'library:manage' | 'users:manage' | 'groups:manage' | 'consultations' | 'settings' | 'roles' | 'audit';

const PERMS: Record<Role, Perm[]> = {
  admin: ['library:manage', 'users:manage', 'groups:manage', 'consultations', 'settings', 'roles', 'audit'],
  bibliothecaire: ['library:manage', 'users:manage', 'groups:manage', 'consultations'],
  membre: [],
};

export const can = (user: User | undefined, perm: Perm): boolean => !!user && PERMS[user.role].includes(perm);
export const isStaff = (user: User | undefined): boolean => !!user && user.role !== 'membre';

/** La double authentification est-elle exigée pour cet utilisateur ? */
export function mfaRequired(user: User): boolean {
  const mode = setting('enforce_2fa');
  return mode === 'all' || (mode === 'staff' && isStaff(user));
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------
const SESSION_COOKIE = config.secureCookies ? '__Host-bib_sid' : 'bib_sid';
const XSRF_COOKIE = config.secureCookies ? '__Host-bib_xsrf' : 'bib_xsrf';
export const FLASH_COOKIE = 'bib_flash';

export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* cookie mal formé : ignoré */
    }
  }
  return out;
}

export function setCookie(res: Response, name: string, value: string, maxAgeSec?: number): void {
  res.cookie(name, value, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: 'lax',
    path: '/',
    ...(maxAgeSec !== undefined ? { maxAge: maxAgeSec * 1000 } : {}),
  });
}

export const clearCookie = (res: Response, name: string): void => {
  res.clearCookie(name, { httpOnly: true, secure: config.secureCookies, sameSite: 'lax', path: '/' });
};

// ---------------------------------------------------------------------------
// Sessions (jeton opaque aléatoire ; seule son empreinte SHA-256 est stockée)
// ---------------------------------------------------------------------------
export async function createSession(req: Request, res: Response, userId: number, mfaPending: boolean): Promise<void> {
  const token = randomToken(32);
  const now = sqlNow();
  await run(
    `INSERT INTO sessions (id, user_id, csrf, mfa_pending, ip, user_agent, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sha256(token), userId, randomToken(24), mfaPending ? 1 : 0, req.clientIp,
    String(req.headers['user-agent'] || '').slice(0, 300), now, now, sqlNow(config.sessionAbsoluteHours * 3600_000),
  );
  setCookie(res, SESSION_COOKIE, token);
}

export async function destroySession(req: Request, res: Response): Promise<void> {
  if (req.sessionId) await run('DELETE FROM sessions WHERE id = ?', req.sessionId);
  clearCookie(res, SESSION_COOKIE);
}

export async function completeMfa(req: Request): Promise<void> {
  // Nouveau jeton CSRF après élévation de privilège
  if (req.sessionId) await run('UPDATE sessions SET mfa_pending = 0, csrf = ? WHERE id = ?', randomToken(24), req.sessionId);
}

export const revokeUserSessions = async (userId: number, exceptId?: string): Promise<void> => {
  await run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', userId, exceptId ?? '');
};

/** Middleware : charge la session, l'utilisateur et le jeton CSRF. */
export async function sessionMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  req.clientIp = (req.ip || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  await loadSettings();
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];

  if (token && token.length < 100) {
    const id = sha256(token);
    const s = await get<SessionRow>('SELECT * FROM sessions WHERE id = ?', id);
    const now = sqlNow();
    const idleLimit = sqlNow(-config.sessionIdleMinutes * 60_000);
    if (s && s.expires_at > now && s.last_seen_at > idleLimit) {
      const user = await get<User>(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, s.user_id);
      if (user && user.status === 'active') {
        req.user = user;
        setContextUser(`${user.name} <${user.email}> #${user.id}`);
        req.sessionId = id;
        req.mfaPending = !!s.mfa_pending;
        req.csrfToken = s.csrf;
        if (s.last_seen_at < sqlNow(-60_000)) await run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, id);
        if (!s.mfa_pending && (!user.last_seen_at || user.last_seen_at < sqlNow(-5 * 60_000))) {
          await run('UPDATE users SET last_seen_at = ? WHERE id = ?', now, user.id);
        }
      } else {
        await run('DELETE FROM sessions WHERE id = ?', id);
      }
    } else if (s) {
      await run('DELETE FROM sessions WHERE id = ?', id);
    }
    if (!req.user) clearCookie(res, SESSION_COOKIE);
  }

  if (!req.csrfToken) {
    // Visiteur anonyme : jeton CSRF dérivé (HMAC) d'un cookie aléatoire
    let seed = cookies[XSRF_COOKIE];
    if (!seed || !/^[A-Za-z0-9_-]{20,64}$/.test(seed)) {
      seed = randomToken(24);
      setCookie(res, XSRF_COOKIE, seed);
    }
    req.csrfToken = hmac(`csrf:${seed}`);
  }
  next();
}

// ---------------------------------------------------------------------------
// CSRF : jeton synchronisé + contrôle de l'origine
// ---------------------------------------------------------------------------
function originOk(req: Request): boolean {
  const origin = req.headers.origin || (req.headers.referer ? safeOrigin(req.headers.referer) : '');
  if (!origin) return true; // anciens navigateurs : le jeton reste vérifié
  const self = `${req.protocol}://${req.get('host')}`;
  return origin === config.baseOrigin || origin === self;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'invalid';
  }
}

export function verifyCsrf(req: Request): boolean {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sent = typeof body._csrf === 'string' ? body._csrf : String(req.headers['x-csrf-token'] || '');
  return originOk(req) && !!sent && safeEqual(sent, req.csrfToken);
}

export function csrfMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (String(req.headers['content-type'] || '').startsWith('multipart/form-data')) {
    res.status(415).send('Type de contenu non pris en charge.');
    return;
  }
  if (!verifyCsrf(req)) {
    res.status(403);
    if (String(req.headers.accept || '').includes('application/json')) return void res.json({ error: 'Jeton de sécurité invalide ou expiré. Rechargez la page.' });
    res.send('Jeton de sécurité invalide ou expiré. Rechargez la page et réessayez.');
    return;
  }
  next();
}

// ---------------------------------------------------------------------------
// Garde-fous d'accès
// ---------------------------------------------------------------------------
const ALLOWED_WITHOUT_2FA = new Set(['/compte/securite', '/compte/2fa/activer', '/deconnexion']);

/** Utilisateur connecté et actif (2FA validée, et activée si elle est exigée pour son rôle). */
export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const json = String(req.headers.accept || '').includes('application/json');
  if (!req.user) {
    if (json) return void res.status(401).json({ error: 'Session expirée : reconnectez-vous.' });
    return void res.redirect(`/connexion?next=${encodeURIComponent(req.originalUrl)}`);
  }
  if (req.mfaPending) return void res.redirect('/connexion/2fa');
  if (mfaRequired(req.user) && !req.user.totp_enabled && !ALLOWED_WITHOUT_2FA.has(req.path)) {
    return void res.redirect('/compte/securite?obligatoire=1');
  }
  req.lib = await loadAccess(req.user);
  next();
}

/** Connecté (y compris pendant la vérification 2FA, pour les pages qui le permettent). */
export function requireLogin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) return void res.redirect('/connexion');
  if (req.mfaPending && !['/connexion/2fa', '/deconnexion'].includes(req.path)) return void res.redirect('/connexion/2fa');
  next();
}

export function requirePerm(perm: Perm) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!can(req.user, perm)) return next(new ForbiddenError());
    next();
  };
}

export class ForbiddenError extends Error {
  status = 403;
  constructor(message = "Vous n'avez pas les droits nécessaires pour cette action.") {
    super(message);
  }
}

export class NotFoundError extends Error {
  status = 404;
  constructor(what = 'Élément') {
    super(`${what} introuvable.`);
  }
}

export class BadRequestError extends Error {
  status = 400;
}

// ---------------------------------------------------------------------------
// Messages flash (cookie signé, lu une seule fois)
// ---------------------------------------------------------------------------
export type Flash = { type: 'success' | 'error' | 'info'; text: string };

export function flash(res: Response, type: Flash['type'], text: string): void {
  const payload = Buffer.from(JSON.stringify({ type, text: text.slice(0, 500) })).toString('base64url');
  setCookie(res, FLASH_COOKIE, `${payload}.${hmac(`flash:${payload}`)}`, 60);
}

export function readFlash(req: Request, res: Response): Flash | null {
  const c = parseCookies(req)[FLASH_COOKIE];
  if (!c) return null;
  clearCookie(res, FLASH_COOKIE);
  const [payload, sig] = c.split('.');
  if (!payload || !sig || !safeEqual(sig, hmac(`flash:${payload}`))) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Flash;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Journaux : actions (audit) et consultations
// ---------------------------------------------------------------------------
const userLabel = (req: Request | null) => (req?.user ? `${req.user.name} <${req.user.email}>` : req ? 'Visiteur' : 'Système');

export async function audit(req: Request | null, action: string, entity?: string, entityId?: number | null, details?: unknown): Promise<void> {
  await run(
    'INSERT INTO audit_log (user_id, user_label, ip, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?, ?, ?)',
    req?.user?.id ?? null,
    userLabel(req),
    req?.clientIp ?? null,
    action,
    entity ?? null,
    entityId ?? null,
    details === undefined ? null : typeof details === 'string' ? details : JSON.stringify(details),
  );
}

/**
 * Consultation d'un élément ou d'un fichier. Une même consultation (personne, objet, action)
 * n'est enregistrée qu'une fois par période de 30 minutes, pour garder un journal lisible.
 */
export async function logAccess(req: Request, action: 'view' | 'play' | 'open' | 'download', itemId: number, fileId: number | null = null): Promise<void> {
  if (!req.user) return;
  const recent = await scalar<number>(
    'SELECT COUNT(*) FROM access_log WHERE user_id = ? AND item_id = ? AND file_id IS NOT DISTINCT FROM ? AND action = ? AND at > ?',
    req.user.id, itemId, fileId, action, sqlNow(-30 * 60_000),
  );
  if (recent) return;
  await run('INSERT INTO access_log (user_id, user_label, ip, item_id, file_id, action) VALUES (?, ?, ?, ?, ?, ?)',
    req.user.id, userLabel(req), req.clientIp, itemId, fileId, action);
}

// ---------------------------------------------------------------------------
// Limitation de débit (fenêtre fixe, stockée en base : partagée entre instances Vercel)
// ---------------------------------------------------------------------------
export async function rateLimited(key: string, max: number, windowMs: number): Promise<boolean> {
  return Boolean(await scalar<boolean>('SELECT rate_hit(?, ?, ?)', key.slice(0, 300), max, windowMs));
}

export async function resetRate(key: string): Promise<void> {
  await run('DELETE FROM rate_limits WHERE key = ?', key.slice(0, 300));
}

/** Adresse de retour sûre (chemin local uniquement). */
export function safeNext(next: unknown): string {
  const n = typeof next === 'string' ? next : '';
  return /^\/(?![/\\])[\w\-/?=&%.#]*$/.test(n) ? n : '';
}

/** Lien du portail : variable PORTAL_URL, sinon réglage de l'administration. */
export function portalUrl(): string {
  const v = config.portal.url || setting('portal_url');
  return /^https:\/\/[^\s"'<>]+$/.test(v) || /^http:\/\/localhost(:\d+)?(\/\S*)?$/.test(v) ? v : '';
}
