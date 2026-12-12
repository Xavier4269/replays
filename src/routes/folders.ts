import { Router, type Request, type Response } from 'express';
import { all, get, run, scalar, tx } from '../db/index.ts';
import { audit, BadRequestError, flash, ForbiddenError, NotFoundError, ROLE_LABELS, type Role } from '../lib/auth.ts';
import { num, sqlNow } from '../lib/format.ts';
import { html, raw } from '../lib/html.ts';
import { Form, idParam } from '../lib/validate.ts';
import {
  Access, computeLevels, idList, LEVEL_HINTS, LEVEL_LABELS, LEVEL_OF, loadFolders, MODE_LABELS,
  type AccessMode, type FolderNode, type Level, type LevelName,
} from '../services/access.ts';
import { ITEM_LIST_COLUMNS, KIND_KEYS, KINDS, trashFolder, visibleItems, type ItemListRow } from '../services/library.ts';
import { appPage } from '../views/layout.ts';
import { folderCard, itemTable } from '../views/library.ts';
import {
  avatar, badge, btn, card, COLORS, csrf, empty, field, folderIcon, FOLDER_ICONS, formErrors, icon, input, pageHeader, pageParam,
  pagination, postBtn, radio, select, swatches,
} from '../views/ui.ts';
import { itemCounts } from './home.ts';

const r = Router();

const MODE_TONES: Record<AccessMode, 'blue' | 'green' | 'violet'> = { inherit: 'blue', members: 'green', restricted: 'violet' };

function folderOr404(lib: Access, id: number, min: Level = 1): FolderNode {
  const f = lib.folder(id);
  if (!f || !lib.can(id, 1)) throw new NotFoundError('Dossier');
  if (!lib.can(id, min)) throw new ForbiddenError();
  return f;
}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === '23505';

// ---------------------------------------------------------------------------
// Formulaire de dossier (création / modification)
// ---------------------------------------------------------------------------
function folderForm(req: Request, res: Response, f: Partial<FolderNode>, parent: FolderNode | null, errors: Record<string, string> = {}): string {
  const lib = req.lib!;
  const isNew = !f.id;
  const mode = f.access_mode ?? (parent ? 'inherit' : 'restricted');
  const crumbs: [string, string][] = parent ? [...lib.crumbs(parent.id), parent].map((x) => [x.name, `/dossiers/${x.id}`] as [string, string]) : [];
  return appPage(req, res, isNew ? 'Nouveau dossier' : f.name ?? 'Dossier', html`
    ${pageHeader(isNew ? (parent ? `Nouveau sous-dossier de « ${parent.name} »` : 'Nouveau dossier') : `Modifier « ${f.name} »`, { crumbs })}
    ${formErrors(errors)}
    <form method="post" action="${isNew ? `/dossiers/nouveau${parent ? `?parent=${parent.id}` : ''}` : `/dossiers/${f.id}/modifier`}" class="stack narrow">${csrf(req)}
      ${card('Dossier', html`<div class="stack">
        ${field('Nom', input('name', f.name, { required: true, maxlength: 120, autofocus: isNew, placeholder: 'Ex. : Assemblées générales' }), { required: true, error: errors.name })}
        ${field('Description', input('description', f.description, { maxlength: 1000, placeholder: 'Facultatif : ce que contient ce dossier' }), { error: errors.description })}
        <div class="field"><span class="field-label">Couleur</span>${swatches('color', f.color ?? parent?.color ?? COLORS[0])}</div>
        <div class="field"><span class="field-label">Icône</span><div class="icon-picks">${FOLDER_ICONS.map((ic) => html`<label class="icon-pick"><input type="radio" name="icon" value="${ic}" ${(f.icon ?? 'folder') === ic ? raw('checked') : ''}><span>${icon(ic)}</span></label>`)}</div></div>
        ${field('Position', input('position', f.position ?? 0, { type: 'number', min: 0, max: 9999 }), { hint: 'Ordre d’affichage parmi les dossiers voisins (0 = en premier).' })}
      </div>`)}
      ${card('Qui peut y accéder ?', html`<div class="stack">
        ${parent ? radio('access_mode', 'inherit', mode === 'inherit', MODE_LABELS.inherit[0], MODE_LABELS.inherit[1]) : ''}
        ${radio('access_mode', 'members', mode === 'members', MODE_LABELS.members[0], MODE_LABELS.members[1])}
        ${radio('access_mode', 'restricted', mode === 'restricted', MODE_LABELS.restricted[0], `${MODE_LABELS.restricted[1]}${lib.librarian ? '' : ' Vous en gardez la gestion.'}`)}
        ${errors.access_mode ? html`<span class="field-error">${errors.access_mode}</span>` : ''}
        <p class="muted small">Les personnes et groupes autorisés se règlent ensuite dans « Accès ».</p>
      </div>`)}
      <div class="form-actions"><button class="btn btn-primary" type="submit">${isNew ? 'Créer le dossier' : 'Enregistrer'}</button>
        <a class="btn btn-ghost" href="${isNew ? (parent ? `/dossiers/${parent.id}` : '/') : `/dossiers/${f.id}`}">Annuler</a></div>
    </form>`, { activeFolder: f.id ?? parent?.id });
}

function readFolder(f: Form, hasParent: boolean) {
  const name = f.text('name', { required: true, max: 120 });
  if (name && /[\u0000-\u001f]/.test(name)) f.error('name', 'Caractères invalides.');
  const mode = f.oneOf('access_mode', ['inherit', 'members', 'restricted'] as const) ?? (hasParent ? 'inherit' : 'restricted');
  if (mode === 'inherit' && !hasParent) f.error('access_mode', 'Un dossier racine ne peut pas hériter : choisissez « Tous les membres » ou « Restreint ».');
  return {
    name: name ?? '',
    description: f.text('description', { max: 1000 }),
    color: COLORS.includes(f.raw('color')) ? f.raw('color') : COLORS[0],
    icon: FOLDER_ICONS.includes(f.raw('icon')) ? f.raw('icon') : 'folder',
    position: f.int('position', { min: 0, max: 9999 }) ?? 0,
    access_mode: mode as AccessMode,
  };
}

/** Un non-administrateur qui restreint un dossier en garde la gestion (sinon il s'en exclurait). */
async function keepManagerAccess(req: Request, folderId: number): Promise<void> {
  if (req.lib!.librarian) return;
  await run(
    `INSERT INTO folder_access (folder_id, user_id, level, granted_by) VALUES (?, ?, 'gestion', ?)
     ON CONFLICT (folder_id, user_id) WHERE user_id IS NOT NULL DO UPDATE SET level = 'gestion'`,
    folderId, req.user!.id, req.user!.id,
  );
}

r.get('/dossiers/nouveau', (req, res) => {
  const lib = req.lib!;
  const parentId = idParam(req.query.parent);
  const parent = parentId ? folderOr404(lib, parentId, 3) : null;
  if (!parent && !lib.librarian) throw new ForbiddenError('Seuls les administrateurs et bibliothécaires créent des dossiers à la racine.');
  res.send(folderForm(req, res, {}, parent));
});

r.post('/dossiers/nouveau', async (req, res) => {
  const lib = req.lib!;
  const parentId = idParam(req.query.parent);
  const parent = parentId ? folderOr404(lib, parentId, 3) : null;
  if (!parent && !lib.librarian) throw new ForbiddenError();
  const f = new Form(req.body);
  const v = readFolder(f, !!parent);
  if (!f.ok) return void res.status(400).send(folderForm(req, res, v, parent, f.errors));
  let id: number;
  try {
    id = await tx(async () => {
      const newId = (await run(
        'INSERT INTO folders (parent_id, name, description, color, icon, position, access_mode, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        parent?.id ?? null, v.name, v.description, v.color, v.icon, v.position, v.access_mode, req.user!.id, req.user!.id,
      )).id;
      if (v.access_mode === 'restricted') await keepManagerAccess(req, newId);
      return newId;
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    f.error('name', 'Un dossier de ce nom existe déjà à cet endroit.');
    return void res.status(400).send(folderForm(req, res, v, parent, f.errors));
  }
  await audit(req, 'folder.create', 'folder', id, { name: v.name, parent: parent?.id ?? null, mode: v.access_mode });
  flash(res, 'success', `Dossier « ${v.name} » créé.`);
  res.redirect(`/dossiers/${id}`);
});

// ---------------------------------------------------------------------------
// Contenu d'un dossier
// ---------------------------------------------------------------------------
r.get('/dossiers/:id', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id));
  const level = lib.level(f.id);
  const kind = KIND_KEYS.includes(String(req.query.type) as ItemListRow['kind']) ? String(req.query.type) : '';
  const sort = ['date', 'recent', 'titre'].includes(String(req.query.tri)) ? String(req.query.tri) : 'date';
  const page = pageParam(req);
  const v = visibleItems(lib);
  const where = `${v.where} AND i.folder_id = ?${kind ? ' AND i.kind = ?' : ''}`;
  const params = [...v.params, f.id, ...(kind ? [kind] : [])];
  const order = sort === 'titre' ? 'lower(i.title)' : sort === 'recent' ? 'i.updated_at DESC' : 'i.meeting_date DESC NULLS LAST, i.created_at DESC';
  const total = await scalar<number>(`SELECT COUNT(*) FROM items i WHERE ${where}`, ...params);
  const rows = await all<ItemListRow>(`SELECT ${ITEM_LIST_COLUMNS} FROM items i WHERE ${where} ORDER BY i.pinned DESC, ${order}, i.id DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const subs = lib.visibleChildren(f.id);
  const counts = await itemCounts(subs.map((s) => s.id));
  const following = Boolean(await get('SELECT 1 FROM folder_subscriptions WHERE user_id = ? AND folder_id = ?', req.user!.id, f.id));
  const canDelete = level >= 3 && lib.descendants(f.id).every((d) => lib.can(d, 3));

  const menu = level >= 3 ? html`<details class="menu"><summary class="btn btn-secondary">${icon('sliders')}Gérer</summary><div class="menu-body action-list">
      ${btn('Modifier le dossier', `/dossiers/${f.id}/modifier`, { tone: 'ghost', icon: 'edit' })}
      ${btn('Accès et autorisations', `/dossiers/${f.id}/acces`, { tone: 'ghost', icon: 'key' })}
      ${btn('Nouveau sous-dossier', `/dossiers/nouveau?parent=${f.id}`, { tone: 'ghost', icon: 'folderplus' })}
      ${btn('Déplacer', `/dossiers/${f.id}/deplacer`, { tone: 'ghost', icon: 'move' })}
      ${canDelete ? postBtn(req, `/dossiers/${f.id}/supprimer`, 'Mettre à la corbeille', { tone: 'ghost', icon: 'trash', confirm: `Mettre « ${f.name} » et tout son contenu à la corbeille ? Vous pourrez le restaurer pendant le délai de conservation.` }) : ''}
    </div></details>` : '';

  const body = html`
    ${pageHeader(f.name, {
      lead: folderIcon(f, 'lg'),
      crumbs: [['Bibliothèque', '/'], ...lib.crumbs(f.id).map((x) => [x.name, `/dossiers/${x.id}`] as [string, string])],
      subtitle: html`${f.description ? html`${f.description} · ` : ''}${badge(MODE_LABELS[f.access_mode][0], MODE_TONES[f.access_mode])} ${badge(`Votre accès : ${LEVEL_LABELS[level].toLowerCase()}`, level >= 3 ? 'violet' : level === 2 ? 'blue' : 'gray')}`,
      actions: html`
        ${postBtn(req, `/dossiers/${f.id}/suivre`, following ? 'Suivi' : 'Suivre', { tone: following ? 'secondary' : 'ghost', icon: following ? 'check' : 'bellplus', title: following ? 'Ne plus recevoir d’e-mail pour ce dossier' : 'Recevoir un e-mail à chaque nouvel élément' })}
        ${menu}
        ${level >= 2 ? btn('Ajouter', `/elements/nouveau?dossier=${f.id}`, { tone: 'primary', icon: 'plus' }) : ''}`,
    })}
    ${subs.length ? html`<div class="folder-grid">${subs.map((s) => folderCard(s, { items: counts.get(s.id), subfolders: lib.visibleChildren(s.id).length }, lib))}</div>` : ''}
    <div class="row-between">
      <h2 class="section-title">${num(total)} élément${total > 1 ? 's' : ''}</h2>
      <form class="filters" method="get" action="/dossiers/${f.id}">
        ${select('type', KIND_KEYS.map((k) => [k, KINDS[k].label] as [string, string]), kind, { empty: 'Tous les types', autosubmit: true })}
        ${select('tri', [['date', 'Date de réunion'], ['recent', 'Dernières modifications'], ['titre', 'Titre (A → Z)']], sort, { autosubmit: true })}
        <noscript><button class="btn btn-secondary btn-sm" type="submit">Filtrer</button></noscript>
      </form>
    </div>
    ${card('', rows.length ? html`${itemTable(lib, rows)}${pagination(req, page, total, 50)}`
      : empty(kind ? 'Aucun élément de ce type' : 'Ce dossier est vide', level >= 2 ? 'Ajoutez une réunion, un enregistrement, un compte rendu ou une note.' : 'Aucun élément pour l’instant.',
        level >= 2 ? btn('Ajouter un élément', `/elements/nouveau?dossier=${f.id}`, { tone: 'primary', icon: 'plus' }) : '', 'folder'), { flush: true })}`;
  res.send(appPage(req, res, f.name, body, { activeFolder: f.id }));
});

r.post('/dossiers/:id/suivre', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id));
  const del = await run('DELETE FROM folder_subscriptions WHERE user_id = ? AND folder_id = ?', req.user!.id, f.id);
  if (!del.changes) await run('INSERT INTO folder_subscriptions (user_id, folder_id) VALUES (?, ?) ON CONFLICT DO NOTHING', req.user!.id, f.id);
  flash(res, 'success', del.changes ? `Vous ne suivez plus « ${f.name} ».` : `Vous suivez « ${f.name} » : un e-mail vous préviendra de chaque nouvel élément.`);
  res.redirect(`/dossiers/${f.id}`);
});

// ---------------------------------------------------------------------------
// Modifier
// ---------------------------------------------------------------------------
r.get('/dossiers/:id/modifier', (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  res.send(folderForm(req, res, f, f.parent_id ? lib.byId.get(f.parent_id) ?? null : null));
});

r.post('/dossiers/:id/modifier', async (req, res) => {
  const lib = req.lib!;
  const cur = folderOr404(lib, idParam(req.params.id), 3);
  const parent = cur.parent_id ? lib.byId.get(cur.parent_id) ?? null : null;
  const f = new Form(req.body);
  const v = readFolder(f, !!parent);
  if (!f.ok) return void res.status(400).send(folderForm(req, res, { ...cur, ...v }, parent, f.errors));
  try {
    await tx(async () => {
      await run('UPDATE folders SET name = ?, description = ?, color = ?, icon = ?, position = ?, access_mode = ?, updated_by = ?, updated_at = ? WHERE id = ?',
        v.name, v.description, v.color, v.icon, v.position, v.access_mode, req.user!.id, sqlNow(), cur.id);
      if (v.access_mode === 'restricted' && cur.access_mode !== 'restricted') await keepManagerAccess(req, cur.id);
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    f.error('name', 'Un dossier de ce nom existe déjà à cet endroit.');
    return void res.status(400).send(folderForm(req, res, { ...cur, ...v }, parent, f.errors));
  }
  await audit(req, 'folder.update', 'folder', cur.id, cur.access_mode !== v.access_mode ? { mode: `${cur.access_mode} → ${v.access_mode}` } : undefined);
  flash(res, 'success', 'Dossier enregistré.');
  res.redirect(`/dossiers/${cur.id}`);
});

// ---------------------------------------------------------------------------
// Accès et autorisations
// ---------------------------------------------------------------------------
type Grant = { id: number; folder_id: number; user_id: number | null; group_id: number | null; level: LevelName; name: string | null; email: string | null; avatar_color: string | null; group_name: string | null; group_color: string | null; members: number | null };

const grantsOf = (folderIds: number[]) => all<Grant>(
  `SELECT fa.id, fa.folder_id, fa.user_id, fa.group_id, fa.level, u.name, u.email, u.avatar_color, g.name AS group_name, g.color AS group_color,
          (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = fa.group_id) AS members
   FROM folder_access fa LEFT JOIN users u ON u.id = fa.user_id LEFT JOIN groups g ON g.id = fa.group_id
   WHERE fa.folder_id = ANY(string_to_array(?, ',')::bigint[]) ORDER BY fa.group_id IS NULL, g.name, u.name`,
  idList(folderIds),
);

/** Niveau effectif de chaque utilisateur actif sur un dossier (« Qui a accès ? »). */
async function effectiveAccess(folderId: number) {
  const folders = await loadFolders();
  const users = await all<{ id: number; name: string; email: string; role: Role; avatar_color: string | null }>("SELECT id, name, email, role, avatar_color FROM users WHERE status = 'active' ORDER BY name LIMIT 2000");
  const grants = await all<{ folder_id: number; user_id: number | null; group_id: number | null; lvl: number }>(
    "SELECT folder_id, user_id, group_id, CASE level WHEN 'gestion' THEN 3 WHEN 'contribution' THEN 2 ELSE 1 END AS lvl FROM folder_access");
  const memberships = await all<{ group_id: number; user_id: number }>('SELECT group_id, user_id FROM group_members');
  const groupsOf = new Map<number, Set<number>>();
  for (const m of memberships) groupsOf.set(m.user_id, (groupsOf.get(m.user_id) ?? new Set()).add(m.group_id));
  const out: { user: (typeof users)[number]; level: Level }[] = [];
  for (const u of users) {
    const mine = new Map<number, Level>();
    const gs = groupsOf.get(u.id) ?? new Set();
    for (const g of grants) {
      if (g.user_id === u.id || (g.group_id !== null && gs.has(g.group_id))) mine.set(g.folder_id, Math.max(mine.get(g.folder_id) ?? 0, g.lvl) as Level);
    }
    const level = computeLevels(folders, mine, u.role !== 'membre').levels.get(folderId) ?? 0;
    if (level) out.push({ user: u, level });
  }
  return out;
}

r.get('/dossiers/:id/acces', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  // Chaîne d'héritage : ce dossier, puis ses parents tant qu'il n'est pas restreint
  const chain: FolderNode[] = [];
  for (let cur: FolderNode | undefined = f; cur; cur = cur.access_mode !== 'restricted' && cur.parent_id ? lib.byId.get(cur.parent_id) : undefined) chain.push(cur);
  const grants = await grantsOf(chain.map((c) => c.id));
  const own = grants.filter((g) => g.folder_id === f.id);
  const inherited = grants.filter((g) => g.folder_id !== f.id);
  const membersFrom = chain.find((c) => c.access_mode === 'members');
  const users = await all<{ id: number; name: string; email: string }>("SELECT id, name, email FROM users WHERE status IN ('active', 'pending') ORDER BY name LIMIT 2000");
  const groups = await all<{ id: number; name: string }>('SELECT id, name FROM groups ORDER BY name');
  const effective = await effectiveAccess(f.id);
  const levels = Object.entries(LEVEL_OF).map(([k]) => [k, LEVEL_LABELS[LEVEL_OF[k as LevelName]]] as [string, string]);
  const who = (g: Grant) => g.group_id
    ? html`<span class="cell-main">${folderIcon({ icon: 'users', color: g.group_color ?? '#0ea5e9' })}<span><strong>${g.group_name}</strong><small class="muted">groupe · ${g.members ?? 0} membre(s)</small></span></span>`
    : html`<span class="cell-main">${avatar(g.name, g.avatar_color, 'sm')}<span><strong>${g.name}</strong><small class="muted">${g.email}</small></span></span>`;

  const body = html`
    ${pageHeader('Accès et autorisations', { lead: folderIcon(f, 'lg'), crumbs: [['Bibliothèque', '/'], ...[...lib.crumbs(f.id), f].map((x) => [x.name, `/dossiers/${x.id}`] as [string, string])],
      subtitle: html`Mode : ${badge(MODE_LABELS[f.access_mode][0], MODE_TONES[f.access_mode])} ${MODE_LABELS[f.access_mode][1]} <a href="/dossiers/${f.id}/modifier">Changer</a>` })}
    <div class="grid-2-1">
      <div class="stack">
        ${card('Accès accordés sur ce dossier', own.length ? html`<table class="table"><tbody>${own.map((g) => html`<tr>
            <td>${who(g)}</td>
            <td><form method="post" action="/dossiers/${f.id}/acces/${g.id}" class="row-form">${csrf(req)}${select('level', levels, g.level, { autosubmit: true })}<noscript><button class="btn btn-secondary btn-sm">OK</button></noscript></form></td>
            <td class="right">${postBtn(req, `/dossiers/${f.id}/acces/${g.id}/retirer`, 'Retirer', { tone: 'ghost', sm: true, icon: 'x', confirm: 'Retirer cet accès ?' })}</td></tr>`)}</tbody></table>`
          : html`<p class="muted card-body">Aucun accès propre à ce dossier.${f.access_mode === 'restricted' ? ' Seuls les administrateurs et bibliothécaires le voient.' : ''}</p>`, { flush: true })}
        ${card('Ajouter un accès', html`<div class="stack">
          <form method="post" action="/dossiers/${f.id}/acces" class="row-form">${csrf(req)}
            ${field('Personne', select('user_id', users.map((u) => [u.id, `${u.name} — ${u.email}`] as [number, string]), '', { empty: '— Choisir une personne —' }))}
            ${field('Niveau', select('level', levels, 'lecture'))}
            <button class="btn btn-primary" type="submit">${icon('plus')}Ajouter</button></form>
          <form method="post" action="/dossiers/${f.id}/acces" class="row-form">${csrf(req)}
            ${field('Groupe', select('group_id', groups.map((g) => [g.id, g.name] as [number, string]), '', { empty: groups.length ? '— Choisir un groupe —' : 'Aucun groupe' }))}
            ${field('Niveau', select('level', levels, 'lecture'))}
            <button class="btn btn-secondary" type="submit">${icon('plus')}Ajouter</button></form>
          <ul class="list compact small">${(Object.keys(LEVEL_HINTS) as LevelName[]).map((k) => html`<li><span><strong>${LEVEL_LABELS[LEVEL_OF[k]]}</strong> <span class="muted">${LEVEL_HINTS[k]}</span></span></li>`)}</ul>
        </div>`)}
        ${f.access_mode !== 'restricted' && (inherited.length || membersFrom) ? card('Accès hérités', html`<table class="table"><tbody>
          ${membersFrom ? html`<tr><td><span class="cell-main">${folderIcon({ icon: 'users', color: '#10b981' })}<span><strong>Tous les membres</strong><small class="muted">membres actifs</small></span></span></td><td>${LEVEL_LABELS[1]}</td><td class="small muted">${membersFrom.id === f.id ? 'ce dossier' : html`via <a href="/dossiers/${membersFrom.id}/acces">${membersFrom.name}</a>`}</td></tr>` : ''}
          ${inherited.map((g) => html`<tr><td>${who(g)}</td><td>${LEVEL_LABELS[LEVEL_OF[g.level]]}</td><td class="small muted">via <a href="/dossiers/${g.folder_id}/acces">${lib.byId.get(g.folder_id)?.name}</a></td></tr>`)}
          </tbody></table>`, { flush: true }) : ''}
      </div>
      <aside class="stack">
        ${card(html`Qui a accès ? <span class="muted small">${effective.length}</span>`, effective.length ? html`<ul class="list compact">${effective.map((e) => html`<li><span class="cell-main">${avatar(e.user.name, e.user.avatar_color, 'sm')}<span><strong>${e.user.name}</strong><small class="muted">${e.user.role !== 'membre' ? ROLE_LABELS[e.user.role] : e.user.email}</small></span></span>${badge(LEVEL_LABELS[e.level], e.level === 3 ? 'violet' : e.level === 2 ? 'blue' : 'gray')}</li>`)}</ul>`
          : html`<p class="muted small">Personne.</p>`)}
      </aside>
    </div>`;
  res.send(appPage(req, res, 'Accès', body, { activeFolder: f.id }));
});

r.post('/dossiers/:id/acces', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  const form = new Form(req.body);
  const level = form.oneOf('level', ['lecture', 'contribution', 'gestion'] as const, { required: true });
  const userId = idParam(form.raw('user_id'));
  const groupId = idParam(form.raw('group_id'));
  if (!level || (!userId && !groupId)) throw new BadRequestError('Choisissez une personne ou un groupe, et un niveau.');
  if (userId) {
    const u = await get<{ id: number; name: string }>("SELECT id, name FROM users WHERE id = ? AND status <> 'suspended'", userId);
    if (!u) throw new NotFoundError('Personne');
    await run(`INSERT INTO folder_access (folder_id, user_id, level, granted_by) VALUES (?, ?, ?, ?)
      ON CONFLICT (folder_id, user_id) WHERE user_id IS NOT NULL DO UPDATE SET level = excluded.level, granted_by = excluded.granted_by`, f.id, u.id, level, req.user!.id);
    await audit(req, 'access.grant', 'folder', f.id, { user: u.id, level });
    flash(res, 'success', `${u.name} : ${LEVEL_LABELS[LEVEL_OF[level]].toLowerCase()} sur « ${f.name} ».`);
  } else {
    const g = await get<{ id: number; name: string }>('SELECT id, name FROM groups WHERE id = ?', groupId);
    if (!g) throw new NotFoundError('Groupe');
    await run(`INSERT INTO folder_access (folder_id, group_id, level, granted_by) VALUES (?, ?, ?, ?)
      ON CONFLICT (folder_id, group_id) WHERE group_id IS NOT NULL DO UPDATE SET level = excluded.level, granted_by = excluded.granted_by`, f.id, g.id, level, req.user!.id);
    await audit(req, 'access.grant', 'folder', f.id, { group: g.id, level });
    flash(res, 'success', `Groupe « ${g.name} » : ${LEVEL_LABELS[LEVEL_OF[level]].toLowerCase()} sur « ${f.name} ».`);
  }
  res.redirect(`/dossiers/${f.id}/acces`);
});

/** Un non-administrateur ne peut pas retirer ou réduire son propre accès de gestion (il perdrait la main). */
async function guardSelf(req: Request, grantId: number, folderId: number): Promise<{ id: number; user_id: number | null; level: string }> {
  const g = await get<{ id: number; user_id: number | null; level: string }>('SELECT id, user_id, level FROM folder_access WHERE id = ? AND folder_id = ?', grantId, folderId);
  if (!g) throw new NotFoundError('Accès');
  if (g.user_id === req.user!.id && !req.lib!.librarian) throw new ForbiddenError('Vous ne pouvez pas modifier votre propre accès : demandez-le à un autre gestionnaire.');
  return g;
}

r.post('/dossiers/:id/acces/:grant', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  const g = await guardSelf(req, idParam(req.params.grant), f.id);
  const level = new Form(req.body).oneOf('level', ['lecture', 'contribution', 'gestion'] as const, { required: true });
  if (!level) throw new BadRequestError('Niveau invalide.');
  await run('UPDATE folder_access SET level = ?, granted_by = ? WHERE id = ?', level, req.user!.id, g.id);
  await audit(req, 'access.change', 'folder', f.id, { grant: g.id, level: `${g.level} → ${level}` });
  flash(res, 'success', 'Accès modifié.');
  res.redirect(`/dossiers/${f.id}/acces`);
});

r.post('/dossiers/:id/acces/:grant/retirer', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  const g = await guardSelf(req, idParam(req.params.grant), f.id);
  await run('DELETE FROM folder_access WHERE id = ?', g.id);
  await audit(req, 'access.revoke', 'folder', f.id, { grant: g.id, user: g.user_id, level: g.level });
  flash(res, 'success', 'Accès retiré.');
  res.redirect(`/dossiers/${f.id}/acces`);
});

// ---------------------------------------------------------------------------
// Déplacer
// ---------------------------------------------------------------------------
r.get('/dossiers/:id/deplacer', (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  const exclude = new Set([f.id, ...lib.descendants(f.id)]);
  const options = lib.options(3, exclude);
  res.send(appPage(req, res, 'Déplacer', html`
    ${pageHeader(`Déplacer « ${f.name} »`, { lead: folderIcon(f, 'lg'), crumbs: [['Bibliothèque', '/'], ...[...lib.crumbs(f.id), f].map((x) => [x.name, `/dossiers/${x.id}`] as [string, string])] })}
    <form method="post" action="/dossiers/${f.id}/deplacer" class="stack narrow">${csrf(req)}
      ${card('Destination', html`<div class="stack">
        ${field('Nouveau dossier parent', select('parent_id', [...(lib.librarian ? [[0, '— Racine de la bibliothèque —'] as [number, string]] : []), ...options], f.parent_id ?? 0, { required: true }),
          { hint: 'Seuls les dossiers que vous gérez sont proposés. Le dossier garde son contenu et ses accès propres ; s’il hérite, il prendra les accès de son nouveau parent.' })}
      </div>`)}
      <div class="form-actions"><button class="btn btn-primary" type="submit">${icon('move')}Déplacer</button><a class="btn btn-ghost" href="/dossiers/${f.id}">Annuler</a></div>
    </form>`, { activeFolder: f.id }));
});

r.post('/dossiers/:id/deplacer', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  const dest = idParam(new Form(req.body).raw('parent_id'));
  if (dest && (dest === f.id || lib.descendants(f.id).includes(dest))) throw new BadRequestError('Impossible de placer un dossier dans lui-même ou dans un de ses sous-dossiers.');
  if (dest) folderOr404(lib, dest, 3);
  else if (!lib.librarian) throw new ForbiddenError('Seuls les administrateurs et bibliothécaires placent un dossier à la racine.');
  if ((f.parent_id ?? 0) === dest) return void res.redirect(`/dossiers/${f.id}`);
  // Un dossier qui « hérite » placé à la racine devient restreint (jamais d'ouverture involontaire)
  const toRootFromInherit = !dest && f.access_mode === 'inherit';
  try {
    await tx(async () => {
      await run('UPDATE folders SET parent_id = ?, access_mode = ?, updated_by = ?, updated_at = ? WHERE id = ?',
        dest || null, toRootFromInherit ? 'restricted' : f.access_mode, req.user!.id, sqlNow(), f.id);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new BadRequestError('Un dossier du même nom existe déjà à la destination : renommez-le d’abord.');
    throw e;
  }
  await audit(req, 'folder.move', 'folder', f.id, { from: f.parent_id, to: dest || null });
  flash(res, toRootFromInherit ? 'info' : 'success', toRootFromInherit ? 'Dossier déplacé à la racine et passé en accès restreint : vérifiez ses accès.' : 'Dossier déplacé.');
  res.redirect(toRootFromInherit ? `/dossiers/${f.id}/acces` : `/dossiers/${f.id}`);
});

// ---------------------------------------------------------------------------
// Corbeille
// ---------------------------------------------------------------------------
r.post('/dossiers/:id/supprimer', async (req, res) => {
  const lib = req.lib!;
  const f = folderOr404(lib, idParam(req.params.id), 3);
  if (!lib.descendants(f.id).every((d) => lib.can(d, 3))) throw new ForbiddenError('Ce dossier contient des sous-dossiers que vous ne gérez pas.');
  await trashFolder(req.user!.id, f.id);
  await audit(req, 'folder.trash', 'folder', f.id, { name: f.name });
  flash(res, 'success', `« ${f.name} » a été mis à la corbeille.`);
  res.redirect(f.parent_id && lib.can(f.parent_id, 1) ? `/dossiers/${f.parent_id}` : '/');
});

export default r;
