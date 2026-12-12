import { Router, type Request, type Response } from 'express';
import { all, get, run, setting } from '../db/index.ts';
import { audit, flash, rateLimited, ROLE_LABELS } from '../lib/auth.ts';
import { sqlNow } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { Form } from '../lib/validate.ts';
import { appPage } from '../views/layout.ts';
import { avatar, card, checkbox, COLORS, csrf, field, formErrors, icon, input, pageHeader, swatches } from '../views/ui.ts';

const r = Router();

async function profilePage(req: Request, res: Response, errors: Record<string, string> = {}): Promise<string> {
  const user = req.user!;
  const u = (await get<{ name: string; email: string; avatar_color: string | null; notify_email: number }>(
    'SELECT name, email, avatar_color, notify_email FROM users WHERE id = ?', user.id))!;
  const groups = await all<{ name: string }>('SELECT g.name FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ? ORDER BY g.name', user.id);
  const posted = Object.keys(errors).length ? (req.body as Record<string, string>) : null;
  const v = { ...u, ...(posted ?? {}) } as unknown as Record<string, string | null>;
  const lib = req.lib!;
  const body = html`
    ${pageHeader('Mon profil', { lead: avatar(u.name, u.avatar_color, 'lg'), subtitle: html`${u.email} · ${ROLE_LABELS[user.role]}`, actions: html`<a class="btn btn-secondary" href="/compte/securite">${icon('shield')}Sécurité</a>` })}
    ${formErrors(errors)}
    <div class="grid-2-1">
      <form method="post" action="/compte/profil" class="stack">
        ${csrf(req)}
        ${card('Identité', html`<div class="stack">
          ${field('Prénom et nom', input('name', v.name, { required: true, maxlength: 120, autocomplete: 'name' }), { required: true, error: errors.name })}
          <div class="field"><span class="field-label">Couleur de l’avatar</span>${swatches('avatar_color', v.avatar_color)}</div>
          ${checkbox('notify_email', posted ? posted.notify_email === '1' : u.notify_email === 1, 'Recevoir les e-mails des dossiers que je suis', 'Un e-mail à chaque nouvel élément publié dans un dossier suivi.')}
          <div><button class="btn btn-primary" type="submit">Enregistrer</button></div>
        </div>`)}
      </form>
      <aside class="stack">
        ${card('Mes accès', html`<dl class="kv small">
          <dt>Rôle</dt><dd>${ROLE_LABELS[user.role]}</dd>
          <dt>Groupes</dt><dd>${groups.length ? groups.map((g) => html`<span class="tag">${g.name}</span>`) : html`<span class="muted">aucun</span>`}</dd>
          <dt>Dossiers ouverts</dt><dd>${lib.idsWith(1).length}</dd>
          <dt>En contribution</dt><dd>${lib.idsWith(2).length}</dd>
        </dl>`)}
        ${card('Mes données', html`<p class="muted small">Téléchargez les données vous concernant (profil, groupes, éléments créés, favoris, abonnements, consultations) au format JSON.</p>
          <a class="btn btn-secondary" href="/compte/export">${icon('download')}Exporter mes données</a>
          <p class="muted small" style="margin-top:12px">Pour supprimer votre compte, adressez-vous à un administrateur${setting('org_email') ? html` (<a href="mailto:${setting('org_email')}">${setting('org_email')}</a>)` : ''}.</p>`)}
      </aside>
    </div>`;
  return appPage(req, res, 'Mon profil', body);
}

r.get('/compte/profil', async (req, res) => {
  res.send(await profilePage(req, res));
});

r.post('/compte/profil', async (req, res) => {
  const f = new Form(req.body);
  const name = f.text('name', { required: true, max: 120 });
  const color = COLORS.includes(f.raw('avatar_color')) ? f.raw('avatar_color') : null;
  if (!f.ok || !name) return void res.status(400).send(await profilePage(req, res, f.errors));
  await run('UPDATE users SET name = ?, avatar_color = ?, notify_email = ?, updated_at = ? WHERE id = ?', name, color, f.bool('notify_email') ? 1 : 0, sqlNow(), req.user!.id);
  flash(res, 'success', 'Profil enregistré.');
  res.redirect('/compte/profil');
});

r.get('/compte/export', async (req, res) => {
  const id = req.user!.id;
  if (await rateLimited(`export:${id}`, 5, 3600_000)) return void res.status(429).send('Trop d’exports : réessayez plus tard.');
  const data = {
    exporte_le: new Date().toISOString(),
    bibliotheque: setting('org_name'),
    profil: await get('SELECT id, email, name, role, status, avatar_color, notify_email, created_at, last_login_at FROM users WHERE id = ?', id),
    groupes: await all('SELECT g.name, gm.added_at FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ?', id),
    elements_crees: await all('SELECT id, folder_id, kind, title, description, body, meeting_date, created_at, updated_at, deleted_at FROM items WHERE created_by = ? ORDER BY id', id),
    fichiers_envoyes: await all('SELECT id, item_id, original_name, size_bytes, created_at FROM files WHERE uploaded_by = ? ORDER BY id', id),
    favoris: await all('SELECT item_id, created_at FROM favorites WHERE user_id = ?', id),
    abonnements: await all('SELECT folder_id, created_at FROM folder_subscriptions WHERE user_id = ?', id),
    consultations: await all('SELECT at, item_id, file_id, action, ip FROM access_log WHERE user_id = ? ORDER BY id DESC LIMIT 5000', id),
  };
  await audit(req, 'gdpr.export', 'user', id);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="mes-donnees-${new Date().toISOString().slice(0, 10)}.json"`);
  res.send(JSON.stringify(data, null, 2));
});

export default r;
