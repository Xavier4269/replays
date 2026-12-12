import { Router, type Request, type Response } from 'express';
import { config, smtpEnabled, storageReady, storageRemote } from '../config.ts';
import { all, get, run, scalar, setSetting, settings, tx } from '../db/index.ts';
import {
  audit, BadRequestError, can, flash, ForbiddenError, NotFoundError, portalUrl, rateLimited, requirePerm, revokeUserSessions,
  ROLE_HINTS, ROLE_LABELS, type Role, type User,
} from '../lib/auth.ts';
import { fmtBytes, fmtDateTime, num, sqlNow, timeAgo } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { queueEmail } from '../lib/mailer.ts';
import { portalEnabled } from '../lib/portal-sso.ts';
import { ensureBucket } from '../lib/storage.ts';
import { EMAIL_RE, Form, idParam, qs } from '../lib/validate.ts';
import { LEVEL_LABELS, LEVEL_OF, type LevelName } from '../services/access.ts';
import { appPage } from '../views/layout.ts';
import {
  avatar, badge, btn, card, checkbox, COLORS, csrf, empty, field, folderIcon, formErrors, icon, input, pageHeader, pageParam, pagination,
  postBtn, radio, select, stat, swatches, textarea, USER_STATUS,
} from '../views/ui.ts';
import { issueUserToken } from './auth.ts';

const r = Router();
const ROLES = ['admin', 'bibliothecaire', 'membre'] as const;

// ---------------------------------------------------------------------------
// Vue d'ensemble
// ---------------------------------------------------------------------------
r.get('/admin', requirePerm('users:manage'), async (req, res) => {
  const since = sqlNow(-30 * 86_400_000);
  const s = await get<Record<string, number>>(
    `SELECT (SELECT COUNT(*) FROM users WHERE status = 'active') AS active,
            (SELECT COUNT(*) FROM users WHERE status = 'pending') AS pending,
            (SELECT COUNT(*) FROM users WHERE status = 'active' AND last_seen_at >= ?) AS seen30,
            (SELECT COUNT(*) FROM folders WHERE deleted_at IS NULL) AS folders,
            (SELECT COUNT(*) FROM items WHERE deleted_at IS NULL) AS items,
            (SELECT COUNT(*) FROM files WHERE status = 'ready' AND deleted_at IS NULL) AS files,
            (SELECT COALESCE(SUM(size_bytes), 0) FROM files WHERE status = 'ready') AS bytes,
            (SELECT COUNT(*) FROM files WHERE status = 'pending') AS uploads,
            (SELECT COUNT(*) FROM access_log WHERE at >= ?) AS views30,
            (SELECT COUNT(*) FROM storage_deletions WHERE attempts > 0) AS storage_errors,
            (SELECT COUNT(*) FROM groups) AS groups`,
    since, since,
  );
  const storage = storageRemote() ? `Supabase Storage, bucket privé « ${config.storage.bucket} ».` : config.onVercel ? 'NON CONFIGURÉ : renseignez SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY.' : 'Disque local (développement uniquement).';
  const checks: [boolean, string, string][] = [
    [storageReady() && (storageRemote() || !config.isProd), 'Stockage des fichiers', storage],
    [smtpEnabled(), 'E-mails (SMTP)', smtpEnabled() ? 'Envoi réel des e-mails.' : 'Non configuré : les invitations sont seulement journalisées (liens à transmettre vous-même).'],
    [Boolean(config.cronSecret), 'Tâche quotidienne', config.cronSecret ? 'Purge de la corbeille, des envois abandonnés et des sessions.' : 'CRON_SECRET absent : la purge automatique ne tourne pas.'],
    [settings().enforce_2fa !== 'none', 'Double authentification', settings().enforce_2fa === 'all' ? 'Obligatoire pour tout le monde.' : settings().enforce_2fa === 'staff' ? 'Obligatoire pour les administrateurs et bibliothécaires.' : 'Facultative : activez-la dans Paramètres.'],
    [portalEnabled(), 'Connexion via le portail', portalEnabled() ? `Portail relié (application « ${config.portal.appCode} »).` : 'Facultatif : PORTAL_SUPABASE_URL / PORTAL_SUPABASE_KEY absents.'],
    [!s?.storage_errors, 'Effacement des fichiers', s?.storage_errors ? `${s.storage_errors} fichier(s) en attente d’effacement après erreur : nouvel essai chaque jour.` : 'Aucune erreur.'],
  ];
  const recent = await all<{ id: number; name: string; email: string; status: string; avatar_color: string | null; created_at: string }>('SELECT id, name, email, status, avatar_color, created_at FROM users ORDER BY id DESC LIMIT 6');
  const body = html`
    ${pageHeader('Vue d’ensemble', { subtitle: 'Santé, contenu et activité de la bibliothèque.', actions: html`${btn('Inviter des personnes', '/admin/invitations', { tone: 'primary', icon: 'mail' })}` })}
    <div class="stats">
      ${stat('Utilisateurs actifs', num(s?.active), { href: '/admin/utilisateurs', hint: `${num(s?.seen30)} actifs sur 30 jours` })}
      ${stat('Invitations en attente', num(s?.pending), { href: '/admin/utilisateurs?statut=pending', tone: s?.pending ? 'amber' : undefined })}
      ${stat('Dossiers', num(s?.folders), { hint: `${num(s?.groups)} groupe(s)`, href: '/admin/groupes' })}
      ${stat('Éléments', num(s?.items), { hint: `${num(s?.files)} fichiers` })}
      ${stat('Stockage utilisé', fmtBytes(s?.bytes), { hint: s?.uploads ? `${num(s.uploads)} envoi(s) en cours` : 'aucun envoi en cours' })}
      ${stat('Consultations (30 j)', num(s?.views30), { href: '/admin/consultations' })}
    </div>
    <div class="grid-2">
      ${card('Configuration', html`<ul class="list checks">${checks.map(([ok, label, hint]) => html`<li><span><strong>${ok ? icon('check') : icon('alert')} ${label}</strong><small class="muted">${hint}</small></span>${badge(ok ? 'OK' : 'À faire', ok ? 'green' : 'amber')}</li>`)}</ul>`,
        { actions: storageRemote() ? postBtn(req, '/admin/stockage/verifier', 'Vérifier le stockage', { sm: true, icon: 'database' }) : '' })}
      ${card('Dernières personnes ajoutées', html`<ul class="list">${recent.map((u) => html`<li><a class="cell-main" href="/admin/utilisateurs/${u.id}">${avatar(u.name, u.avatar_color, 'sm')}<span><strong>${u.name}</strong><small class="muted">${u.email} · ${timeAgo(u.created_at)}</small></span></a>${badge(USER_STATUS[u.status]?.[0] ?? u.status, USER_STATUS[u.status]?.[1] ?? 'gray')}</li>`)}</ul>`)}
    </div>`;
  res.send(appPage(req, res, 'Administration', body));
});

r.post('/admin/stockage/verifier', requirePerm('users:manage'), async (req, res) => {
  try {
    const result = await ensureBucket();
    const text = { ok: 'Bucket privé présent et accessible.', created: 'Bucket privé créé.', secured: 'Le bucket était public : il a été rendu privé.', local: 'Stockage local.' }[result];
    await audit(req, 'storage.check', 'settings', null, result);
    flash(res, 'success', `Stockage vérifié : ${text}`);
  } catch (e) {
    flash(res, 'error', (e as Error).message);
  }
  res.redirect('/admin');
});

// ---------------------------------------------------------------------------
// Utilisateurs
// ---------------------------------------------------------------------------
r.get('/admin/utilisateurs', requirePerm('users:manage'), async (req, res) => {
  const q = qs(req.query.q);
  const statut = ['pending', 'active', 'suspended'].includes(String(req.query.statut)) ? String(req.query.statut) : '';
  const role = (ROLES as readonly string[]).includes(String(req.query.role)) ? String(req.query.role) : '';
  const page = pageParam(req);
  const conds = ['TRUE'];
  const params: (string | number)[] = [];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    conds.push("(name ILIKE ? ESCAPE '\\' OR email ILIKE ? ESCAPE '\\')");
    params.push(like, like);
  }
  if (statut) conds.push('status = ?'), params.push(statut);
  if (role) conds.push('role = ?'), params.push(role);
  const where = conds.join(' AND ');
  const total = await scalar<number>(`SELECT COUNT(*) FROM users WHERE ${where}`, ...params);
  const rows = await all<{ id: number; name: string; email: string; role: Role; status: string; avatar_color: string | null; totp_enabled: number; created_at: string; last_seen_at: string | null; groups: string | null }>(
    `SELECT u.id, u.name, u.email, u.role, u.status, u.avatar_color, u.totp_enabled, u.created_at, u.last_seen_at,
            (SELECT string_agg(g.name, ', ' ORDER BY g.name) FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = u.id) AS groups
     FROM users u WHERE ${where} ORDER BY u.status = 'pending' DESC, lower(u.name) LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const body = html`
    ${pageHeader('Utilisateurs', { subtitle: `${num(total)} compte(s)`, actions: btn('Inviter des personnes', '/admin/invitations', { tone: 'primary', icon: 'mail' }) })}
    <form class="filters" method="get" action="/admin/utilisateurs">
      <input type="search" name="q" value="${q}" placeholder="Nom ou e-mail…" maxlength="100" aria-label="Rechercher">
      ${select('statut', [['active', 'Actifs'], ['pending', 'Invitation envoyée'], ['suspended', 'Suspendus']], statut, { empty: 'Tous les statuts', autosubmit: true })}
      ${select('role', ROLES.map((x) => [x, ROLE_LABELS[x]] as [string, string]), role, { empty: 'Tous les rôles', autosubmit: true })}
      <button class="btn btn-secondary" type="submit">${icon('search')}Filtrer</button>
    </form>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Personne</th><th>Rôle</th><th>Groupes</th><th>Statut</th><th>Dernière visite</th></tr></thead><tbody>
      ${rows.map((u) => html`<tr data-href="/admin/utilisateurs/${u.id}">
        <td><a class="cell-main" href="/admin/utilisateurs/${u.id}">${avatar(u.name, u.avatar_color, 'sm')}<span><strong>${u.name}</strong><small class="muted">${u.email}</small></span></a></td>
        <td>${ROLE_LABELS[u.role]}${u.role !== 'membre' && !u.totp_enabled ? html` ${badge('sans 2FA', 'amber')}` : ''}</td>
        <td class="small">${u.groups ?? html`<span class="muted">—</span>`}</td>
        <td>${badge(USER_STATUS[u.status]?.[0] ?? u.status, USER_STATUS[u.status]?.[1] ?? 'gray')}</td>
        <td class="small">${u.last_seen_at ? timeAgo(u.last_seen_at) : '—'}</td></tr>`)}
      </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucun compte', 'Aucun compte ne correspond à ces critères.', undefined, 'users'), { flush: true })}`;
  res.send(appPage(req, res, 'Utilisateurs', body));
});

/** Un bibliothécaire ne gère que les membres ; personne ne se gère soi-même ici. */
function canManage(actor: User, target: { id: number; role: Role }): boolean {
  if (actor.id === target.id) return false;
  if (actor.role === 'admin') return true;
  return target.role === 'membre';
}

type UserRow = { id: number; name: string; email: string; role: Role; status: string; avatar_color: string | null; totp_enabled: number; created_at: string; last_login_at: string | null; last_seen_at: string | null; suspended_reason: string | null; has_password: boolean };

r.get('/admin/utilisateurs/:id', requirePerm('users:manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const u = id ? await get<UserRow>('SELECT id, name, email, role, status, avatar_color, totp_enabled, created_at, last_login_at, last_seen_at, suspended_reason, password_hash IS NOT NULL AS has_password FROM users WHERE id = ?', id) : undefined;
  if (!u) throw new NotFoundError('Utilisateur');
  const actor = req.user!;
  const manage = canManage(actor, u);
  const groups = await all<{ id: number; name: string; member: boolean }>('SELECT g.id, g.name, EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ?) AS member FROM groups g ORDER BY g.name', u.id);
  const grants = await all<{ folder_id: number; level: LevelName }>('SELECT folder_id, level FROM folder_access WHERE user_id = ? ORDER BY folder_id', u.id);
  const views = await all<{ at: string; action: string; item_id: number | null; title: string | null }>(
    'SELECT a.at, a.action, a.item_id, i.title FROM access_log a LEFT JOIN items i ON i.id = a.item_id WHERE a.user_id = ? ORDER BY a.id DESC LIMIT 10', u.id);
  const history = await all<{ at: string; action: string; user_label: string | null; ip: string | null }>(
    "SELECT at, action, user_label, ip FROM audit_log WHERE entity = 'user' AND entity_id = ? ORDER BY id DESC LIMIT 12", u.id);
  const lib = req.lib!;
  const body = html`
    ${pageHeader(u.name, { lead: avatar(u.name, u.avatar_color, 'lg'), crumbs: [['Utilisateurs', '/admin/utilisateurs']], subtitle: html`${u.email} · ${ROLE_LABELS[u.role]} · ${badge(USER_STATUS[u.status]?.[0] ?? u.status, USER_STATUS[u.status]?.[1] ?? 'gray')}` })}
    <div class="grid-2-1">
      <div class="stack">
        ${card('Compte', html`<dl class="kv">
          <dt>Créé le</dt><dd>${fmtDateTime(u.created_at)}</dd>
          <dt>Mot de passe</dt><dd>${u.has_password ? 'défini' : 'aucun (invitation en attente ou connexion par le portail)'}</dd>
          <dt>Double authentification</dt><dd>${u.totp_enabled ? badge('activée', 'green') : badge('non activée', 'gray')}</dd>
          <dt>Dernière connexion</dt><dd>${fmtDateTime(u.last_login_at)}</dd>
          ${u.suspended_reason ? html`<dt>Motif de suspension</dt><dd>${u.suspended_reason}</dd>` : ''}
          <dt>Accès directs</dt><dd>${grants.length ? grants.map((g) => { const f = lib.byId.get(g.folder_id); return f ? html`<a class="tag" href="/dossiers/${f.id}/acces">${lib.pathLabel(f.id) || f.name} · ${LEVEL_LABELS[LEVEL_OF[g.level]].toLowerCase()}</a> ` : ''; }) : html`<span class="muted">aucun (accès via les groupes et les dossiers ouverts à tous)</span>`}</dd>
        </dl>`)}
        ${card('Groupes', html`<form method="post" action="/admin/utilisateurs/${u.id}/groupes" class="stack">${csrf(req)}
          ${groups.length ? html`<div class="chips">${groups.map((g) => html`<label class="chip-check"><input type="checkbox" name="groups" value="${g.id}" ${g.member ? 'checked' : ''} ${can(actor, 'groups:manage') ? '' : 'disabled'}><span>${g.name}</span></label>`)}</div>` : html`<p class="muted small">Aucun groupe. <a href="/admin/groupes">Créer un groupe</a></p>`}
          ${groups.length && can(actor, 'groups:manage') ? html`<div><button class="btn btn-secondary btn-sm" type="submit">Enregistrer les groupes</button></div>` : ''}</form>`)}
        ${card('Dernières consultations', views.length ? html`<ul class="list compact small">${views.map((v) => html`<li><span>${({ view: 'A consulté', play: 'A lu', open: 'A ouvert', download: 'A téléchargé' } as Record<string, string>)[v.action] ?? v.action} ${v.item_id && v.title ? html`<a href="/elements/${v.item_id}">${v.title}</a>` : html`<span class="muted">un élément supprimé</span>`}</span><small class="muted">${fmtDateTime(v.at)}</small></li>`)}</ul>` : html`<p class="muted small">Aucune consultation.</p>`, { actions: html`<a class="small" href="/admin/consultations?q=${encodeURIComponent(u.email)}">Tout voir</a>` })}
        ${card('Historique du compte', history.length ? html`<ul class="timeline">${history.map((h) => html`<li><span>${h.action}</span><small class="muted">${fmtDateTime(h.at)} · ${h.user_label ?? 'Système'}${h.ip ? ` · ${h.ip}` : ''}</small></li>`)}</ul>` : html`<p class="muted">Aucun événement.</p>`)}
      </div>
      <aside class="stack">
        ${manage ? card('Actions', html`<div class="action-list">
          ${u.status === 'pending' || !u.has_password ? postBtn(req, `/admin/utilisateurs/${u.id}/reinviter`, 'Renvoyer l’invitation', { icon: 'mail' }) : ''}
          ${u.status === 'active' ? html`<form method="post" action="/admin/utilisateurs/${u.id}/suspendre" class="stack" data-confirm="Suspendre ce compte ? Il sera déconnecté immédiatement.">${csrf(req)}
              ${input('reason', '', { maxlength: 300, placeholder: 'Motif (communiqué à la personne)' })}<button class="btn btn-danger" type="submit">${icon('lock')}Suspendre</button></form>` : ''}
          ${u.status === 'suspended' ? postBtn(req, `/admin/utilisateurs/${u.id}/reactiver`, 'Réactiver le compte', { icon: 'unlock' }) : ''}
          ${can(actor, 'roles') ? html`<form method="post" action="/admin/utilisateurs/${u.id}/role" class="stack">${csrf(req)}${ROLES.map((x) => radio('role', x, u.role === x, ROLE_LABELS[x], ROLE_HINTS[x]))}<button class="btn btn-secondary btn-sm" type="submit">Changer le rôle</button></form>` : ''}
          ${can(actor, 'roles') && u.totp_enabled ? postBtn(req, `/admin/utilisateurs/${u.id}/reinit-2fa`, 'Réinitialiser la 2FA', { tone: 'ghost', icon: 'shield', confirm: 'Désactiver la double authentification de cette personne (téléphone perdu) ?' }) : ''}
          ${can(actor, 'roles') ? postBtn(req, `/admin/utilisateurs/${u.id}/supprimer`, 'Supprimer le compte', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer définitivement ce compte ? Ses contenus restent dans la bibliothèque, sans son nom.' }) : ''}
        </div>`) : card('Actions', html`<p class="muted small">${actor.id === u.id ? 'Gérez votre propre compte depuis Mon profil.' : 'Seul un administrateur peut gérer un administrateur ou un bibliothécaire.'}</p>`)}
      </aside>
    </div>`;
  res.send(appPage(req, res, u.name, body));
});

r.post('/admin/utilisateurs/:id/groupes', requirePerm('groups:manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const u = id ? await get<{ id: number; name: string }>('SELECT id, name FROM users WHERE id = ?', id) : undefined;
  if (!u) throw new NotFoundError('Utilisateur');
  const wanted = new Form(req.body).list('groups').map(idParam).filter(Boolean);
  await tx(async () => {
    await run("DELETE FROM group_members WHERE user_id = ? AND NOT (group_id = ANY(string_to_array(?, ',')::bigint[]))", u.id, wanted.join(',') || '0');
    for (const g of wanted) await run('INSERT INTO group_members (group_id, user_id) SELECT id, ? FROM groups WHERE id = ? ON CONFLICT DO NOTHING', u.id, g);
  });
  await audit(req, 'user.groups', 'user', u.id, { groups: wanted });
  flash(res, 'success', 'Groupes enregistrés.');
  res.redirect(`/admin/utilisateurs/${u.id}`);
});

r.post('/admin/utilisateurs/:id/:action', requirePerm('users:manage'), async (req, res) => {
  const actor = req.user!;
  const id = idParam(req.params.id);
  const action = String(req.params.action);
  const u = id ? await get<{ id: number; name: string; email: string; role: Role; status: string; password_hash: string | null }>('SELECT id, name, email, role, status, password_hash FROM users WHERE id = ?', id) : undefined;
  if (!u) throw new NotFoundError('Utilisateur');
  if (!canManage(actor, u)) throw new ForbiddenError();
  const back = `/admin/utilisateurs/${u.id}`;
  const f = new Form(req.body);
  const org = settings().org_name;

  if (action === 'reinviter') {
    const link = await issueUserToken(u.id, 'invite');
    await queueEmail({ to: u.email, subject: `Votre accès à ${org}`, text: `Bonjour ${u.name},\n\nVotre accès à la bibliothèque ${org} est prêt. Choisissez votre mot de passe (lien valable 7 jours) :\n${link}`, kind: 'security', userId: u.id });
    flash(res, 'success', smtpEnabled() ? 'Invitation renvoyée.' : `Invitation générée (SMTP non configuré). Lien à transmettre : ${link}`);
  } else if (action === 'suspendre') {
    const reason = f.text('reason', { max: 300 });
    await run("UPDATE users SET status = 'suspended', suspended_reason = ? WHERE id = ?", reason, u.id);
    await revokeUserSessions(u.id);
    await queueEmail({ to: u.email, subject: `Votre compte — ${org}`, text: `Bonjour ${u.name},\n\nVotre accès à la bibliothèque a été suspendu.${reason ? `\nMotif : ${reason}` : ''}\n\nPour toute question, répondez à ce message.`, kind: 'account', userId: u.id });
    flash(res, 'success', `Compte de ${u.name} suspendu.`);
  } else if (action === 'reactiver') {
    await run("UPDATE users SET status = CASE WHEN password_hash IS NULL THEN 'pending' ELSE 'active' END, suspended_reason = NULL WHERE id = ?", u.id);
    flash(res, 'success', `Compte de ${u.name} réactivé.`);
  } else if (action === 'role') {
    if (!can(actor, 'roles')) throw new ForbiddenError();
    const role = f.oneOf('role', ROLES, { required: true });
    if (!role) throw new BadRequestError('Rôle invalide.');
    await run('UPDATE users SET role = ? WHERE id = ?', role, u.id);
    await revokeUserSessions(u.id); // nouveaux droits à la prochaine connexion (et 2FA si exigée)
    flash(res, 'success', `${u.name} est maintenant : ${ROLE_LABELS[role]}.`);
  } else if (action === 'reinit-2fa') {
    if (!can(actor, 'roles')) throw new ForbiddenError();
    await run('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = 0 WHERE id = ?', u.id);
    await revokeUserSessions(u.id);
    flash(res, 'success', 'Double authentification réinitialisée.');
  } else if (action === 'supprimer') {
    if (!can(actor, 'roles')) throw new ForbiddenError();
    await audit(req, 'user.delete', 'user', u.id, { email: u.email, name: u.name });
    await run('DELETE FROM users WHERE id = ?', u.id);
    flash(res, 'success', `Compte de ${u.name} supprimé.`);
    return void res.redirect('/admin/utilisateurs');
  } else {
    throw new NotFoundError('Action');
  }
  await audit(req, `user.${action}`, 'user', u.id);
  res.redirect(back);
});

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------
async function inviteForm(req: Request, res: Response, values: Record<string, string | string[]> = {}, errors: Record<string, string> = {}, links: [string, string][] = []): Promise<string> {
  const admin = can(req.user, 'roles');
  const groups = await all<{ id: number; name: string }>('SELECT id, name FROM groups ORDER BY name');
  const chosen = new Set((Array.isArray(values.groups) ? values.groups : []).map(String));
  return appPage(req, res, 'Inviter', html`
    ${pageHeader('Inviter des personnes', { crumbs: [['Utilisateurs', '/admin/utilisateurs']], subtitle: 'Chaque personne reçoit un lien personnel (valable 7 jours) pour choisir son mot de passe. L’accès à la bibliothèque se fait uniquement sur invitation.' })}
    ${links.length ? card('Liens d’invitation', html`<p class="muted small">${smtpEnabled() ? 'Les e-mails sont envoyés. Liens de secours :' : 'SMTP non configuré : transmettez ces liens vous-même (ils ne seront plus affichés).'}</p>
      <ul class="list compact">${links.map(([email, link]) => html`<li><span><strong>${email}</strong><small class="muted truncate">${link}</small></span><button type="button" class="btn btn-secondary btn-sm" data-copy="${link}">${icon('copy')}Copier</button></li>`)}</ul>`) : ''}
    ${formErrors(errors)}
    <form method="post" action="/admin/invitations" class="stack narrow">${csrf(req)}
      ${card('', html`<div class="stack">
        ${field('Adresses e-mail', textarea('emails', values.emails, 6, 5000, { placeholder: 'une adresse par ligne (50 maximum)\nprenom.nom@exemple.be' }), { required: true, error: errors.emails })}
        ${admin ? html`<div class="field"><span class="field-label">Rôle</span>${ROLES.map((x) => radio('role', x, (values.role ?? 'membre') === x, ROLE_LABELS[x], ROLE_HINTS[x]))}</div>` : ''}
        ${groups.length ? html`<div class="field"><span class="field-label">Ajouter aux groupes</span><div class="chips">${groups.map((g) => html`<label class="chip-check"><input type="checkbox" name="groups" value="${g.id}" ${chosen.has(String(g.id)) ? 'checked' : ''}><span>${g.name}</span></label>`)}</div><span class="field-hint">Les personnes accèdent aux dossiers ouverts à ces groupes.</span></div>` : ''}
        ${field('Message personnel (facultatif)', textarea('message', values.message, 3, 1000))}
      </div>`)}
      <div class="form-actions"><button class="btn btn-primary" type="submit">${icon('send')}Envoyer les invitations</button></div>
    </form>`);
}

r.get('/admin/invitations', requirePerm('users:manage'), async (req, res) => {
  res.send(await inviteForm(req, res));
});

r.post('/admin/invitations', requirePerm('users:manage'), async (req, res) => {
  const f = new Form(req.body);
  const values = { emails: f.raw('emails'), role: f.raw('role'), message: f.raw('message'), groups: f.list('groups') };
  const emails = [...new Set(f.raw('emails').split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const invalid = emails.filter((e) => !EMAIL_RE.test(e) || e.length > 254);
  if (!emails.length) return void res.status(400).send(await inviteForm(req, res, values, { emails: 'Indiquez au moins une adresse.' }));
  if (invalid.length) return void res.status(400).send(await inviteForm(req, res, values, { emails: `Adresse(s) invalide(s) : ${invalid.slice(0, 5).join(', ')}` }));
  if (emails.length > 50) return void res.status(400).send(await inviteForm(req, res, values, { emails: '50 adresses maximum par envoi.' }));
  if (await rateLimited(`invite:${req.user!.id}`, 300, 24 * 3600_000)) throw new BadRequestError('Trop d’invitations aujourd’hui.');
  const role: Role = can(req.user, 'roles') && (ROLES as readonly string[]).includes(f.raw('role')) ? (f.raw('role') as Role) : 'membre';
  const groups = can(req.user, 'groups:manage') ? f.list('groups').map(idParam).filter(Boolean) : [];
  const message = f.longText('message', { max: 1000 });
  const org = settings().org_name;
  const links: [string, string][] = [];
  let skipped = 0;
  for (const email of emails) {
    const existing = await get<{ id: number; status: string; password_hash: string | null }>('SELECT id, status, password_hash FROM users WHERE email = ?', email);
    if (existing && (existing.password_hash || existing.status !== 'pending')) {
      skipped++;
      continue;
    }
    const id = existing?.id ?? (await run("INSERT INTO users (email, name, role, status) VALUES (?, ?, ?, 'pending')", email, email.split('@')[0].slice(0, 120), role)).id;
    for (const g of groups) await run('INSERT INTO group_members (group_id, user_id) SELECT id, ? FROM groups WHERE id = ? ON CONFLICT DO NOTHING', id, g);
    const link = await issueUserToken(id, 'invite');
    links.push([email, link]);
    await queueEmail({
      to: email, subject: `${req.user!.name} vous invite à la bibliothèque ${org}`, kind: 'security', userId: id,
      text: `Bonjour,\n\n${req.user!.name} vous donne accès à la bibliothèque ${org} : replays des réunions, enregistrements, comptes rendus et notes.${message ? `\n\n« ${message} »` : ''}\n\nPour activer votre accès et choisir votre mot de passe (lien valable 7 jours) :\n${link}`,
    });
    await audit(req, 'user.invited', 'user', id, { role, groups });
  }
  flash(res, 'success', `${links.length} invitation(s) envoyée(s)${skipped ? `, ${skipped} adresse(s) déjà active(s) ignorée(s)` : ''}.`);
  res.send(await inviteForm(req, res, {}, {}, links));
});

// ---------------------------------------------------------------------------
// Groupes
// ---------------------------------------------------------------------------
r.get('/admin/groupes', requirePerm('groups:manage'), async (req, res) => {
  const groups = await all<{ id: number; name: string; description: string | null; color: string; members: number; folders: number }>(
    `SELECT g.id, g.name, g.description, g.color, (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS members,
            (SELECT COUNT(*) FROM folder_access fa WHERE fa.group_id = g.id) AS folders FROM groups g ORDER BY lower(g.name)`);
  const body = html`
    ${pageHeader('Groupes', { subtitle: 'Ouvrez un dossier à un groupe entier (ex. Conseil d’administration) plutôt qu’à chaque personne : un nouveau membre du groupe y a accès immédiatement.' })}
    ${card('', groups.length ? html`<table class="table table-hover"><tbody>${groups.map((g) => html`<tr data-href="/admin/groupes/${g.id}">
        <td><a class="cell-main" href="/admin/groupes/${g.id}">${folderIcon({ icon: 'users', color: g.color })}<span><strong>${g.name}</strong><small class="muted">${g.description ?? ''}</small></span></a></td>
        <td class="right small">${num(g.members)} membre(s) · ${num(g.folders)} dossier(s)</td></tr>`)}</tbody></table>`
      : empty('Aucun groupe', 'Créez votre premier groupe ci-dessous.', undefined, 'users'), { flush: true })}
    ${card('Nouveau groupe', html`<form method="post" action="/admin/groupes" class="row-form">${csrf(req)}
      ${input('name', '', { required: true, maxlength: 80, placeholder: 'Ex. : Bureau, Bénévoles, Formateurs…' })}
      ${input('description', '', { maxlength: 500, placeholder: 'Description (facultatif)' })}
      <button class="btn btn-primary" type="submit">${icon('plus')}Créer</button></form>`)}`;
  res.send(appPage(req, res, 'Groupes', body));
});

const uniqueGroupError = (e: unknown) => {
  if ((e as { code?: string }).code === '23505') throw new BadRequestError('Un groupe porte déjà ce nom.');
  throw e;
};

r.post('/admin/groupes', requirePerm('groups:manage'), async (req, res) => {
  const f = new Form(req.body);
  const name = f.text('name', { required: true, max: 80 });
  if (!name) throw new BadRequestError('Nom obligatoire.');
  const id = (await run('INSERT INTO groups (name, description, color) VALUES (?, ?, ?)', name, f.text('description', { max: 500 }), COLORS[1]).catch(uniqueGroupError)).id;
  await audit(req, 'group.create', 'group', id, { name });
  flash(res, 'success', `Groupe « ${name} » créé : ajoutez-y des membres.`);
  res.redirect(`/admin/groupes/${id}`);
});

r.get('/admin/groupes/:id', requirePerm('groups:manage'), async (req, res) => {
  const g = await get<{ id: number; name: string; description: string | null; color: string }>('SELECT id, name, description, color FROM groups WHERE id = ?', idParam(req.params.id));
  if (!g) throw new NotFoundError('Groupe');
  const members = await all<{ id: number; name: string; email: string; avatar_color: string | null; status: string }>(
    'SELECT u.id, u.name, u.email, u.avatar_color, u.status FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? ORDER BY lower(u.name)', g.id);
  const others = await all<{ id: number; name: string; email: string }>(
    "SELECT id, name, email FROM users WHERE status <> 'suspended' AND id NOT IN (SELECT user_id FROM group_members WHERE group_id = ?) ORDER BY lower(name) LIMIT 2000", g.id);
  const folders = await all<{ folder_id: number; level: LevelName }>('SELECT folder_id, level FROM folder_access WHERE group_id = ?', g.id);
  const lib = req.lib!;
  const body = html`
    ${pageHeader(g.name, { lead: folderIcon({ icon: 'users', color: g.color }, 'lg'), crumbs: [['Groupes', '/admin/groupes']], subtitle: g.description ?? undefined })}
    <div class="grid-2-1">
      <div class="stack">
        ${card(html`Membres <span class="muted small">${members.length}</span>`, html`
          ${members.length ? html`<ul class="list">${members.map((m) => html`<li><a class="cell-main" href="/admin/utilisateurs/${m.id}">${avatar(m.name, m.avatar_color, 'sm')}<span><strong>${m.name}</strong><small class="muted">${m.email}${m.status !== 'active' ? ` · ${USER_STATUS[m.status]?.[0] ?? m.status}` : ''}</small></span></a>
            ${postBtn(req, `/admin/groupes/${g.id}/retirer`, 'Retirer', { tone: 'ghost', sm: true, icon: 'x', fields: { user_id: m.id } })}</li>`)}</ul>` : html`<p class="muted small">Aucun membre.</p>`}
          ${others.length ? html`<form method="post" action="/admin/groupes/${g.id}/ajouter" class="row-form" style="margin-top:12px">${csrf(req)}
            ${select('user_id', others.map((o) => [o.id, `${o.name} — ${o.email}`] as [number, string]), '', { empty: '— Ajouter une personne —', required: true })}
            <button class="btn btn-secondary" type="submit">${icon('plus')}Ajouter</button></form>` : ''}`)}
        ${card('Dossiers ouverts à ce groupe', folders.length ? html`<ul class="list compact">${folders.map((x) => { const f = lib.byId.get(x.folder_id); return f ? html`<li><a href="/dossiers/${f.id}/acces">${folderIcon(f)} ${lib.pathLabel(f.id) || f.name}</a>${badge(LEVEL_LABELS[LEVEL_OF[x.level]], 'blue')}</li>` : ''; })}</ul>`
          : html`<p class="muted small">Aucun. Ouvrez un dossier au groupe depuis la page « Accès » du dossier.</p>`)}
      </div>
      <aside class="stack">
        ${card('Modifier', html`<form method="post" action="/admin/groupes/${g.id}" class="stack">${csrf(req)}
          ${field('Nom', input('name', g.name, { required: true, maxlength: 80 }))}
          ${field('Description', input('description', g.description, { maxlength: 500 }))}
          <div class="field"><span class="field-label">Couleur</span>${swatches('color', g.color)}</div>
          <div><button class="btn btn-primary btn-sm" type="submit">Enregistrer</button></div></form>`)}
        ${card('Supprimer', html`<p class="muted small">Les membres perdent les accès donnés au groupe. Les comptes ne sont pas supprimés.</p>
          ${postBtn(req, `/admin/groupes/${g.id}/supprimer`, 'Supprimer le groupe', { tone: 'danger', icon: 'trash', confirm: `Supprimer le groupe « ${g.name} » et les accès qui lui sont donnés ?` })}`)}
      </aside>
    </div>`;
  res.send(appPage(req, res, g.name, body));
});

r.post('/admin/groupes/:id', requirePerm('groups:manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const f = new Form(req.body);
  const name = f.text('name', { required: true, max: 80 });
  if (!name) throw new BadRequestError('Nom obligatoire.');
  await run('UPDATE groups SET name = ?, description = ?, color = ? WHERE id = ?', name, f.text('description', { max: 500 }), COLORS.includes(f.raw('color')) ? f.raw('color') : COLORS[1], id).catch(uniqueGroupError);
  await audit(req, 'group.update', 'group', id);
  flash(res, 'success', 'Groupe enregistré.');
  res.redirect(`/admin/groupes/${id}`);
});

r.post('/admin/groupes/:id/:action', requirePerm('groups:manage'), async (req, res) => {
  const g = await get<{ id: number; name: string }>('SELECT id, name FROM groups WHERE id = ?', idParam(req.params.id));
  if (!g) throw new NotFoundError('Groupe');
  const action = String(req.params.action);
  const userId = idParam(new Form(req.body).raw('user_id'));
  if (action === 'ajouter') {
    if (!userId) throw new BadRequestError('Choisissez une personne.');
    await run("INSERT INTO group_members (group_id, user_id) SELECT ?, id FROM users WHERE id = ? AND status <> 'suspended' ON CONFLICT DO NOTHING", g.id, userId);
    await audit(req, 'group.member_add', 'group', g.id, { user: userId });
    flash(res, 'success', 'Personne ajoutée au groupe.');
  } else if (action === 'retirer') {
    await run('DELETE FROM group_members WHERE group_id = ? AND user_id = ?', g.id, userId);
    await audit(req, 'group.member_remove', 'group', g.id, { user: userId });
    flash(res, 'success', 'Personne retirée du groupe.');
  } else if (action === 'supprimer') {
    await audit(req, 'group.delete', 'group', g.id, { name: g.name });
    await run('DELETE FROM groups WHERE id = ?', g.id);
    flash(res, 'success', `Groupe « ${g.name} » supprimé.`);
    return void res.redirect('/admin/groupes');
  } else {
    throw new NotFoundError('Action');
  }
  res.redirect(`/admin/groupes/${g.id}`);
});

// ---------------------------------------------------------------------------
// Consultations (qui a lu, écouté, ouvert, téléchargé quoi)
// ---------------------------------------------------------------------------
const ACTIONS: Record<string, string> = { view: 'Consultation', play: 'Lecture', open: 'Ouverture', download: 'Téléchargement' };

async function accessRows(req: Request, limit: number, offset: number) {
  const q = qs(req.query.q);
  const action = Object.keys(ACTIONS).includes(String(req.query.action)) ? String(req.query.action) : '';
  const conds = ['TRUE'];
  const params: (string | number)[] = [];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    conds.push("(a.user_label ILIKE ? ESCAPE '\\' OR i.title ILIKE ? ESCAPE '\\' OR a.ip ILIKE ? ESCAPE '\\')");
    params.push(like, like, like);
  }
  if (action) conds.push('a.action = ?'), params.push(action);
  const where = conds.join(' AND ');
  const total = await scalar<number>(`SELECT COUNT(*) FROM access_log a LEFT JOIN items i ON i.id = a.item_id WHERE ${where}`, ...params);
  const rows = await all<{ at: string; user_label: string | null; ip: string | null; action: string; item_id: number | null; title: string | null; file_name: string | null }>(
    `SELECT a.at, a.user_label, a.ip, a.action, a.item_id, i.title, f.original_name AS file_name FROM access_log a
     LEFT JOIN items i ON i.id = a.item_id LEFT JOIN files f ON f.id = a.file_id WHERE ${where} ORDER BY a.id DESC LIMIT ? OFFSET ?`, ...params, limit, offset);
  return { q, action, total, rows };
}

r.get('/admin/consultations', requirePerm('consultations'), async (req, res) => {
  const page = pageParam(req);
  const { q, action, total, rows } = await accessRows(req, 100, (page - 1) * 100);
  res.send(appPage(req, res, 'Consultations', html`
    ${pageHeader('Consultations', { subtitle: 'Qui a consulté, lu, ouvert ou téléchargé quoi, et quand. Journal en ajout seul.',
      actions: btn('Exporter (CSV)', `/admin/consultations.csv?q=${encodeURIComponent(q)}&action=${action}`, { icon: 'download' }) })}
    <form class="filters" method="get"><input type="search" name="q" value="${q}" placeholder="Personne, élément, IP…" maxlength="100" aria-label="Rechercher">
      ${select('action', Object.entries(ACTIONS) as [string, string][], action, { empty: 'Toutes les actions', autosubmit: true })}
      <button class="btn btn-secondary" type="submit">${icon('search')}Filtrer</button></form>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Personne</th><th>Action</th><th>Élément</th><th>Fichier</th><th>IP</th></tr></thead><tbody>
      ${rows.map((a) => html`<tr><td class="nowrap small">${fmtDateTime(a.at)}</td><td class="small">${a.user_label ?? '—'}</td><td>${badge(ACTIONS[a.action] ?? a.action, a.action === 'download' ? 'amber' : a.action === 'play' ? 'blue' : 'gray')}</td>
        <td class="small">${a.item_id && a.title ? html`<a href="/elements/${a.item_id}">${a.title}</a>` : html`<span class="muted">supprimé</span>`}</td><td class="small truncate">${a.file_name ?? ''}</td><td class="small">${a.ip ?? ''}</td></tr>`)}
      </tbody></table>${pagination(req, page, total, 100)}` : empty('Aucune consultation', 'Rien ne correspond à ces critères.', undefined, 'eye'), { flush: true })}`, { wide: true }));
});

/** Neutralise les formules (injection CSV) et échappe les guillemets. */
export const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

r.get('/admin/consultations.csv', requirePerm('consultations'), async (req, res) => {
  const { rows } = await accessRows(req, 50_000, 0);
  await audit(req, 'consultations.export', 'access_log', null, { rows: rows.length });
  const lines = [['date_utc', 'personne', 'action', 'element', 'fichier', 'ip'].join(';'),
    ...rows.map((a) => [a.at, a.user_label, ACTIONS[a.action] ?? a.action, a.title ?? '(supprimé)', a.file_name ?? '', a.ip ?? ''].map(csvCell).join(';'))];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="consultations-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(`﻿${lines.join('\r\n')}`);
});

// ---------------------------------------------------------------------------
// Paramètres
// ---------------------------------------------------------------------------
function settingsPage(req: Request, res: Response, errors: Record<string, string> = {}): string {
  const s = settings();
  return appPage(req, res, 'Paramètres', html`
    ${pageHeader('Paramètres', { subtitle: 'Identité de la bibliothèque, sécurité, fichiers et corbeille.' })}
    ${formErrors(errors)}
    <form method="post" action="/admin/parametres" class="stack">${csrf(req)}
      ${card('Bibliothèque', html`<div class="stack">
        <div class="grid-3">
          ${field('Nom', input('org_name', s.org_name, { required: true, maxlength: 80 }), { required: true, error: errors.org_name })}
          ${field('Sous-titre', input('org_tagline', s.org_tagline, { maxlength: 120 }))}
          ${field('Couleur principale', input('org_color', s.org_color, { type: 'color' }))}
        </div>
        <div class="grid-2">
          ${field('E-mail de contact', input('org_email', s.org_email, { type: 'email' }), { error: errors.org_email, hint: 'Adresse de réponse des e-mails.' })}
          ${field('Adresse du portail (bouton « Portail »)', input('portal_url', config.portal.url || s.portal_url, { type: 'url', maxlength: 300, readonly: Boolean(config.portal.url), placeholder: 'https://portail.exemple.be' }), { error: errors.portal_url, hint: config.portal.url ? 'Défini par la variable PORTAL_URL.' : 'Affiche le bouton « → Portail » en haut de chaque page.' })}
        </div>
        ${field('Titre du message d’accueil', input('welcome_title', s.welcome_title, { maxlength: 120 }))}
        ${field('Message d’accueil', textarea('welcome_message', s.welcome_message, 3, 1000))}
      </div>`)}
      <div class="grid-2">
        ${card('Sécurité', html`<div class="stack">
          <span class="field-label">Double authentification obligatoire</span>
          ${radio('enforce_2fa', 'all', s.enforce_2fa === 'all', 'Pour tout le monde', 'Recommandé si la bibliothèque contient des enregistrements sensibles.')}
          ${radio('enforce_2fa', 'staff', s.enforce_2fa === 'staff', 'Pour les administrateurs et bibliothécaires')}
          ${radio('enforce_2fa', 'none', s.enforce_2fa === 'none', 'Facultative')}
          <dl class="kv small"><dt>Session</dt><dd>Déconnexion après ${config.sessionIdleMinutes} min d’inactivité, ${config.sessionAbsoluteHours} h max.</dd>
          <dt>Liens de lecture</dt><dd>Valables ${Math.round(config.storage.mediaTtlSec / 60)} min (vidéo/audio) et ${Math.round(config.storage.openTtlSec / 60)} min (documents).</dd></dl>
        </div>`)}
        ${card('Fichiers et corbeille', html`<div class="stack">
          ${field('Taille maximale par fichier (Mo)', input('max_upload_mb', s.max_upload_mb, { type: 'number', min: 1, max: 51200 }), { error: errors.max_upload_mb, hint: 'Ne peut pas dépasser la limite de votre projet Supabase (50 Mo en offre gratuite ; à relever dans Storage › Settings en offre payante).' })}
          ${field('Conservation dans la corbeille (jours)', input('trash_days', s.trash_days, { type: 'number', min: 1, max: 365 }), { error: errors.trash_days, hint: 'Ensuite, effacement définitif automatique, fichiers compris.' })}
        </div>`)}
      </div>
      <div class="form-actions sticky"><button class="btn btn-primary" type="submit">Enregistrer les paramètres</button></div>
    </form>`);
}

r.get('/admin/parametres', requirePerm('settings'), (req, res) => {
  res.send(settingsPage(req, res));
});

r.post('/admin/parametres', requirePerm('settings'), async (req, res) => {
  const f = new Form(req.body);
  const values: Record<string, string> = {
    org_name: f.text('org_name', { required: true, max: 80 }) ?? '',
    org_tagline: f.text('org_tagline', { max: 120 }) ?? '',
    org_color: f.color('org_color'),
    org_email: f.email('org_email') ?? '',
    welcome_title: f.text('welcome_title', { max: 120 }) ?? '',
    welcome_message: f.longText('welcome_message', { max: 1000 }) ?? '',
    enforce_2fa: f.oneOf('enforce_2fa', ['all', 'staff', 'none'] as const) ?? 'staff',
    max_upload_mb: String(f.int('max_upload_mb', { required: true, min: 1, max: 51200 }) ?? 2048),
    trash_days: String(f.int('trash_days', { required: true, min: 1, max: 365 }) ?? 30),
  };
  if (!config.portal.url) values.portal_url = f.url('portal_url', { max: 300, httpsOnly: config.isProd }) ?? '';
  if (!f.ok) return void res.status(400).send(settingsPage(req, res, f.errors));
  for (const [k, v] of Object.entries(values)) await setSetting(k, v);
  await audit(req, 'settings.update', 'settings', null, Object.keys(values));
  flash(res, 'success', 'Paramètres enregistrés.');
  res.redirect('/admin/parametres');
});

// ---------------------------------------------------------------------------
// Journaux
// ---------------------------------------------------------------------------
r.get('/admin/audit', requirePerm('audit'), async (req, res) => {
  const tab = req.query.onglet === 'donnees' ? 'donnees' : 'actions';
  const page = pageParam(req);
  const q = qs(req.query.q);
  let content;
  if (tab === 'actions') {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const where = q ? "WHERE action ILIKE ? ESCAPE '\\' OR user_label ILIKE ? ESCAPE '\\' OR ip ILIKE ? ESCAPE '\\'" : '';
    const params = q ? [like, like, like] : [];
    const total = await scalar<number>(`SELECT COUNT(*) FROM audit_log ${where}`, ...params);
    const rows = await all<{ at: string; user_label: string | null; ip: string | null; action: string; entity: string | null; entity_id: number | null; details: string | null }>(
      `SELECT at, user_label, ip, action, entity, entity_id, details FROM audit_log ${where} ORDER BY id DESC LIMIT 100 OFFSET ?`, ...params, (page - 1) * 100);
    content = card('', html`<table class="table"><thead><tr><th>Date</th><th>Utilisateur</th><th>Action</th><th>Objet</th><th>Détails</th><th>IP</th></tr></thead><tbody>
      ${rows.map((l) => html`<tr><td class="nowrap small">${fmtDateTime(l.at)}</td><td class="small">${l.user_label ?? '—'}</td><td><code>${l.action}</code></td><td class="small">${l.entity ? `${l.entity}${l.entity_id ? ` #${l.entity_id}` : ''}` : ''}</td><td class="small truncate">${l.details ?? ''}</td><td class="small">${l.ip ?? ''}</td></tr>`)}
      </tbody></table>${pagination(req, page, total, 100)}`, { flush: true });
  } else {
    const total = await scalar<number>('SELECT COUNT(*) FROM data_history');
    const rows = await all<{ at: string; table_name: string; row_id: string | null; operation: string; app_user: string | null; old_data: unknown; new_data: unknown }>(
      "SELECT to_char(at AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS') AS at, table_name, row_id, operation, app_user, old_data, new_data FROM data_history ORDER BY id DESC LIMIT 50 OFFSET ?", (page - 1) * 50);
    const short = (v: unknown) => {
      const s = JSON.stringify(v ?? null);
      return s.length > 160 ? `${s.slice(0, 157)}…` : s;
    };
    const diff = (o: unknown, n: unknown) => {
      const a = (o ?? {}) as Record<string, unknown>;
      const b = (n ?? {}) as Record<string, unknown>;
      return Object.keys({ ...a, ...b }).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => `${k} : ${short(a[k])} → ${short(b[k])}`).join('\n');
    };
    content = card('', html`<table class="table"><thead><tr><th>Date</th><th>Table</th><th>Opération</th><th>Utilisateur</th><th>Changements</th></tr></thead><tbody>
      ${rows.map((h) => html`<tr><td class="nowrap small">${fmtDateTime(h.at)}</td><td><code>${h.table_name}</code> #${h.row_id ?? ''}</td><td>${badge(h.operation, h.operation === 'DELETE' ? 'red' : h.operation === 'INSERT' ? 'green' : 'blue')}</td><td class="small">${h.app_user ?? 'Système'}</td><td><pre class="diff">${diff(h.old_data, h.new_data)}</pre></td></tr>`)}
      </tbody></table>${pagination(req, page, total, 50)}`, { flush: true });
  }
  res.send(appPage(req, res, 'Journal d’audit', html`
    ${pageHeader('Journal d’audit', { subtitle: 'En ajout seul : la base de données refuse toute modification ou suppression de ces journaux.' })}
    <div class="row-between"><nav class="tabs"><a class="${tab === 'actions' ? 'active' : ''}" href="/admin/audit">Actions</a><a class="${tab === 'donnees' ? 'active' : ''}" href="/admin/audit?onglet=donnees">Historique des données</a></nav>
    ${tab === 'actions' ? html`<form class="filters" method="get"><input type="search" name="q" value="${q}" placeholder="Action, utilisateur, IP…" maxlength="100" aria-label="Rechercher"></form>` : ''}</div>
    ${content}`, { wide: true }));
});

r.get('/admin/emails', requirePerm('audit'), async (req, res) => {
  const page = pageParam(req);
  const total = await scalar<number>('SELECT COUNT(*) FROM email_outbox');
  const rows = await all<{ id: number; to_email: string; subject: string; body_text: string; kind: string; status: string; error: string | null; created_at: string; sent_at: string | null }>(
    'SELECT id, to_email, subject, body_text, kind, status, error, created_at, sent_at FROM email_outbox ORDER BY id DESC LIMIT 50 OFFSET ?', (page - 1) * 50);
  const TONE: Record<string, 'green' | 'blue' | 'red' | 'gray'> = { sent: 'green', queued: 'blue', failed: 'red', logged: 'gray' };
  const LABEL: Record<string, string> = { sent: 'Envoyé', queued: 'En file', failed: 'Échec', logged: 'Journalisé (sans SMTP)' };
  res.send(appPage(req, res, 'Journal des e-mails', html`
    ${pageHeader('Journal des e-mails', { subtitle: smtpEnabled() ? 'E-mails envoyés par la bibliothèque.' : 'SMTP non configuré : les e-mails ne partent pas, ils sont seulement enregistrés ici.' })}
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Destinataire</th><th>Objet</th><th>Type</th><th>État</th></tr></thead><tbody>
      ${rows.map((m) => html`<tr><td class="nowrap small">${fmtDateTime(m.created_at)}</td><td class="small">${m.to_email}</td>
        <td><details><summary>${m.subject}</summary>${m.kind === 'security' ? html`<p class="muted small">Contenu masqué : e-mail de sécurité (lien personnel d’activation ou de connexion).</p>` : html`<pre class="mail-body">${m.body_text}</pre>`}</details></td>
        <td><code class="small">${m.kind}</code></td><td>${badge(LABEL[m.status] ?? m.status, TONE[m.status] ?? 'gray')}${m.error ? html`<br><small class="neg">${m.error}</small>` : ''}</td></tr>`)}
      </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucun e-mail', 'Rien n’a encore été envoyé.', undefined, 'mail'), { flush: true })}`, { wide: true }));
});

void checkbox;
void portalUrl;
export default r;
