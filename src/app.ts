import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { waitUntil } from '@vercel/functions';
import { config, storageOrigins } from './config.ts';
import { loadSettings, run, scalar, withContext } from './db/index.ts';
import { csrfMiddleware, requireUser, sessionMiddleware } from './lib/auth.ts';
import { sqlNow } from './lib/format.ts';
import { html } from './lib/html.ts';
import { processOutbox } from './lib/mailer.ts';
import { portalDeletionSignal, syncPortalDeletions } from './lib/portal-deletions.ts';
import { safeEqual } from './lib/security.ts';
import { processStorageDeletions, purgeExpired } from './services/library.ts';
import { appPage, authPage } from './views/layout.ts';
import { empty } from './views/ui.ts';

import authRoutes from './routes/auth.ts';
import ssoRoutes from './routes/sso.ts';
import publicRoutes from './routes/public.ts';
import homeRoutes from './routes/home.ts';
import folderRoutes from './routes/folders.ts';
import itemRoutes from './routes/items.ts';
import fileRoutes from './routes/files.ts';
import trashRoutes from './routes/trash.ts';
import accountRoutes from './routes/account.ts';
import adminRoutes from './routes/admin.ts';

/** Application Express, sans écoute réseau : utilisée par Vercel (api/index.js) et par le serveur local. */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy ? 1 : false);
app.set('query parser', 'simple');

// Contexte par requête (utilisateur courant pour l'historique data_history)
app.use((_req, _res, next) => withContext(() => next()));

// ---------------------------------------------------------------------------
// En-têtes de sécurité
// ---------------------------------------------------------------------------
const storage = storageOrigins().join(' ');
const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src-elem 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  // Lecture des replays et envoi des fichiers directement depuis/vers le stockage privé (liens signés) ;
  // blob: = lecture locale de la durée d'une vidéo avant son envoi (rien n'est transmis)
  `media-src 'self' blob:${storage ? ` ${storage}` : ''}`,
  `connect-src 'self'${storage ? ` ${storage}` : ''}`,
  "form-action 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  ...(config.secureCookies ? ['upgrade-insecure-requests'] : []),
].join('; ');

app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  // Après chaque écriture : e-mails en file et objets à effacer du stockage (une fois les transactions validées)
  if (req.method === 'POST') {
    res.on('finish', () => waitUntil(Promise.all([
      processOutbox().catch((e) => console.error('Envoi des e-mails', e)),
      processStorageDeletions().catch((e) => console.error('Effacement du stockage', e)),
    ])));
  }
  next();
});

app.use('/static', express.static(path.join(config.root, 'public'), { maxAge: config.isProd ? '7d' : 0, index: false, dotfiles: 'deny' }));
app.get('/robots.txt', (_req, res) => void res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
app.get('/sante', async (_req, res) => void res.json({ ok: true, db: (await scalar('SELECT 1')) === 1 }));

// ---------------------------------------------------------------------------
// Tâche planifiée (Vercel Cron) : corbeille, envois abandonnés, stockage, sessions, e-mails
// ---------------------------------------------------------------------------
export async function housekeeping(): Promise<Record<string, unknown>> {
  await run('DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?', sqlNow(), sqlNow(-config.sessionIdleMinutes * 60_000));
  await run('DELETE FROM user_tokens WHERE expires_at < ?', sqlNow(-7 * 86_400_000));
  await run('DELETE FROM rate_limits WHERE reset_at < now()');
  const purged = await purgeExpired();
  let storage = { deleted: 0, errors: 0 };
  for (let i = 0; i < 10; i++) {
    const r = await processStorageDeletions();
    storage = { deleted: storage.deleted + r.deleted, errors: storage.errors + r.errors };
    if (!r.deleted) break;
  }
  return { purged, storage };
}

app.get('/taches/quotidiennes', async (req, res) => {
  const auth = String(req.headers.authorization || '');
  if (!config.cronSecret || !safeEqual(auth, `Bearer ${config.cronSecret}`)) return void res.status(401).json({ error: 'non autorisé' });
  await loadSettings();
  const result = await housekeeping();
  // Comptes supprimés sur le portail : copie locale effacée (rattrapage quotidien)
  const portail = await syncPortalDeletions().catch((e: Error) => ({ error: e.message }));
  await processOutbox();
  res.json({ ok: true, ...result, portail });
});

// Le portail signale la suppression d'un compte : effacement immédiat (sans session ni jeton CSRF)
app.post('/sso/suppression-portail', portalDeletionSignal);

// Formulaires : texte des notes et comptes rendus jusqu'à 200 000 caractères
app.use(express.urlencoded({ extended: false, limit: '3mb', parameterLimit: 500 }));
app.use(sessionMiddleware);
app.use(csrfMiddleware);
app.use((req, res, next) => {
  // Les pages authentifiées ne doivent pas être mises en cache
  if (req.user) res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.use(ssoRoutes);
app.use(authRoutes);
app.use(publicRoutes);

// Tout le reste est réservé aux personnes connectées (contrôle unique : session, 2FA, droits sur l'arborescence)
const members = express.Router();
members.use(requireUser);
members.use(accountRoutes);
members.use(adminRoutes);
members.use(folderRoutes);
members.use(itemRoutes);
members.use(fileRoutes);
members.use(trashRoutes);
members.use(homeRoutes);
app.use(members);

// ---------------------------------------------------------------------------
// 404 & erreurs
// ---------------------------------------------------------------------------
const loggedIn = (req: Request) => Boolean(req.user && !req.mfaPending && req.lib);
const wantsJson = (req: Request) => String(req.headers.accept || '').includes('application/json');

app.use((req: Request, res: Response) => {
  res.status(404);
  if (wantsJson(req)) return void res.json({ error: 'Introuvable.' });
  const body = empty('Page introuvable', "La page demandée n'existe pas, a été déplacée, ou vous n'y avez pas accès.", html`<a class="btn btn-secondary" href="/">Retour à l'accueil</a>`);
  res.send(loggedIn(req) ? appPage(req, res, 'Introuvable', body) : authPage(req, res, 'Introuvable', body));
});

app.use((err: Error & { status?: number; code?: string; type?: string }, req: Request, res: Response, _next: NextFunction) => {
  const status = err.status ?? (err.type === 'entity.too.large' ? 413 : 500);
  if (status >= 500) console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`, err);
  const message = status >= 500 && status !== 502 && status !== 503 ? 'Une erreur inattendue est survenue. Elle a été journalisée.' : status === 413 ? 'Contenu trop volumineux.' : err.message;
  res.status(status);
  if (res.headersSent) return;
  if (wantsJson(req)) return void res.json({ error: message });
  const body = empty(status === 403 ? 'Accès refusé' : status === 404 ? 'Introuvable' : 'Erreur', message, html`<a class="btn btn-secondary" href="/" data-back>Retour</a>`, 'alert');
  res.send(loggedIn(req) ? appPage(req, res, 'Erreur', body) : authPage(req, res, 'Erreur', body));
});

export default app;
