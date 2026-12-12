import { Router, type Request, type Response } from 'express';
import { get, run } from '../db/index.ts';
import { audit, createSession, destroySession, portalUrl, rateLimited, type Role, type User, USER_COLUMNS } from '../lib/auth.ts';
import { sqlNow } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { PortalTokenError, portalEnabled, verifyPortalToken, type PortalRole } from '../lib/portal-sso.ts';
import { authPage } from '../views/layout.ts';
import { csrf } from '../views/ui.ts';

/**
 * Connexion unique depuis le portail.
 * 1. Le portail ouvre  /sso#access_token=…  (le fragment # n'est jamais envoyé au serveur ni journalisé).
 * 2. /static/app.js lit le jeton, efface l'adresse puis l'envoie en POST avec le jeton CSRF.
 * 3. Le serveur fait vérifier le jeton par Supabase, applique les rôles et ouvre une session.
 */
const r = Router();

/** Rôle donné à un compte créé automatiquement depuis le portail. */
const ROLE_FROM_PORTAL: Record<PortalRole, Role> = {
  super_admin: 'admin',
  admin_app: 'admin',
  gestionnaire: 'bibliothecaire',
  membre: 'membre',
  client: 'membre',
  prospect: 'membre',
  affilie: 'membre',
};

function ssoError(req: Request, res: Response, text: string, status = 403): void {
  const portal = portalUrl();
  res.status(status).send(authPage(req, res, 'Connexion via le portail', html`
    <h1>Connexion via le portail</h1>
    <div class="flash flash-error"><span>${text}</span></div>
    ${portal ? html`<a class="btn btn-secondary btn-block" href="${portal}">Retour au portail</a>` : ''}
    <p class="auth-links"><a href="/connexion">Connexion avec un mot de passe</a></p>
  `));
}

r.get('/sso', (req, res) => {
  if (!portalEnabled()) return void ssoError(req, res, "La connexion par le portail n'est pas configurée.", 404);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.send(authPage(req, res, 'Connexion via le portail', html`
    <h1>Connexion en cours…</h1>
    <p class="muted">Vérification de votre identité auprès du portail.</p>
    <form method="post" action="/sso" data-sso>
      ${csrf(req)}
      <input type="hidden" name="access_token" value="">
      <noscript><p class="flash flash-error"><span>Activez JavaScript pour vous connecter via le portail.</span></p></noscript>
    </form>
  `));
});

r.post('/sso', async (req, res) => {
  if (!portalEnabled()) return void ssoError(req, res, "La connexion par le portail n'est pas configurée.", 404);
  if (await rateLimited(`sso-ip:${req.clientIp}`, 30, 15 * 60_000)) {
    return void ssoError(req, res, 'Trop de tentatives. Réessayez dans quelques minutes.', 429);
  }
  const token = typeof req.body?.access_token === 'string' ? req.body.access_token.trim() : '';

  let id;
  try {
    id = await verifyPortalToken(token);
  } catch (e) {
    if (e instanceof PortalTokenError) {
      await audit(req, 'sso.invalid_token', 'user', null);
      return void ssoError(req, res, 'Votre session du portail a expiré. Reconnectez-vous au portail puis rouvrez la bibliothèque.', 401);
    }
    console.error('SSO portail', e);
    return void ssoError(req, res, 'Le portail est momentanément injoignable. Réessayez dans un instant.', 502);
  }

  if (!id.role) {
    await audit(req, 'sso.no_access', 'user', null, { email: id.email });
    return void ssoError(req, res, "Votre compte du portail n'a pas accès à la bibliothèque. Demandez l'accès à un administrateur depuis le portail.");
  }

  let user = await get<User>(`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`, id.email);
  if (user?.status === 'suspended') {
    await audit(req, 'sso.suspended', 'user', user.id);
    return void ssoError(req, res, 'Votre compte de la bibliothèque est suspendu. Contactez un administrateur.');
  }

  if (!user) {
    const role = ROLE_FROM_PORTAL[id.role] ?? 'membre';
    const newId = (await run("INSERT INTO users (email, name, role, status) VALUES (?, ?, ?, 'active')", id.email, id.name, role)).id;
    await audit(req, 'sso.user_created', 'user', newId, { role, portalRole: id.role });
  } else if (user.status === 'pending') {
    // Le portail atteste l'identité et l'accès : l'inscription en attente est validée
    await run("UPDATE users SET status = 'active' WHERE id = ?", user.id);
    await audit(req, 'sso.user_activated', 'user', user.id, { portalRole: id.role });
  }
  user = await get<User>(`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`, id.email);
  if (!user) return void ssoError(req, res, 'Création du compte impossible. Réessayez.', 500);

  // Même déroulé qu'une connexion classique (nouvelle session, double authentification si activée)
  await destroySession(req, res);
  await createSession(req, res, user.id, !!user.totp_enabled);
  if (user.totp_enabled) return void res.redirect('/connexion/2fa');

  await run('UPDATE users SET last_login_at = ? WHERE id = ?', sqlNow(), user.id);
  req.user = user;
  await audit(req, 'auth.login_sso', 'user', user.id, { portalRole: id.role });
  res.redirect('/');
});

export default r;
