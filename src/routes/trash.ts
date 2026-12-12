import { Router, type Request } from 'express';
import { all, run } from '../db/index.ts';
import { audit, BadRequestError, flash, ForbiddenError, NotFoundError } from '../lib/auth.ts';
import { fmtBytes, fmtDateTime, sqlNow } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { Form, idParam } from '../lib/validate.ts';
import { canEditItem, KINDS, purge, trashDays, type Item } from '../services/library.ts';
import { appPage } from '../views/layout.ts';
import { kindIcon } from '../views/library.ts';
import { badge, card, csrf, empty, folderIcon, icon, pageHeader, postBtn } from '../views/ui.ts';

/**
 * Corbeille : tout ce qui est supprimé y reste pendant le délai de conservation (30 jours par défaut),
 * puis est effacé définitivement par la tâche quotidienne (fichiers compris).
 * Restaurer : droits de gestion sur le dossier parent (ou de modification de l'élément).
 * Supprimer définitivement avant l'échéance : administrateurs et bibliothécaires.
 */
const r = Router();

type TFolder = { id: number; parent_id: number | null; name: string; color: string; icon: string; deleted_at: string; deleted_by_name: string | null };
type TItem = Pick<Item, 'id' | 'folder_id' | 'kind' | 'title' | 'created_by'> & { deleted_at: string; deleted_by_name: string | null };
type TFile = { id: number; item_id: number; original_name: string; size_bytes: number; deleted_at: string; deleted_by_name: string | null; folder_id: number; created_by: number | null; title: string; item_deleted: string | null };

async function trashContent(req: Request) {
  const lib = req.lib!;
  const folders = (await all<TFolder>(
    `SELECT f.id, f.parent_id, f.name, f.color, f.icon, f.deleted_at, u.name AS deleted_by_name FROM folders f LEFT JOIN users u ON u.id = f.deleted_by
     WHERE f.deleted_at IS NOT NULL ORDER BY f.deleted_at DESC LIMIT 500`))
    .filter((f) => (f.parent_id === null ? lib.librarian : lib.can(f.parent_id, 3)));
  const items = (await all<TItem>(
    `SELECT i.id, i.folder_id, i.kind, i.title, i.created_by, i.deleted_at, u.name AS deleted_by_name FROM items i LEFT JOIN users u ON u.id = i.deleted_by
     WHERE i.deleted_at IS NOT NULL ORDER BY i.deleted_at DESC LIMIT 500`))
    .filter((i) => lib.alive.has(i.folder_id) && canEditItem(lib, i));
  const files = (await all<TFile>(
    `SELECT f.id, f.item_id, f.original_name, f.size_bytes, f.deleted_at, u.name AS deleted_by_name, i.folder_id, i.created_by, i.title, i.deleted_at AS item_deleted
     FROM files f JOIN items i ON i.id = f.item_id LEFT JOIN users u ON u.id = f.deleted_by
     WHERE f.deleted_at IS NOT NULL ORDER BY f.deleted_at DESC LIMIT 500`))
    .filter((f) => !f.item_deleted && lib.alive.has(f.folder_id) && canEditItem(lib, f));
  return { folders, items, files };
}

const remaining = (deletedAt: string): string => {
  const end = new Date(`${deletedAt.replace(' ', 'T')}Z`).getTime() + trashDays() * 86_400_000;
  const days = Math.max(0, Math.ceil((end - Date.now()) / 86_400_000));
  return days <= 1 ? 'effacé sous 24 h' : `effacé dans ${days} j`;
};

r.get('/corbeille', async (req, res) => {
  const lib = req.lib!;
  const { folders, items, files } = await trashContent(req);
  const purgeBtn = (type: string, id: number, label: string) => lib.librarian
    ? postBtn(req, '/corbeille/purger', '', { tone: 'ghost', sm: true, icon: 'trash', title: 'Supprimer définitivement', fields: { type, id }, confirm: `Supprimer définitivement « ${label} » ? Les fichiers seront effacés du stockage. Action irréversible.` })
    : '';
  const restoreBtn = (type: string, id: number) => postBtn(req, '/corbeille/restaurer', 'Restaurer', { sm: true, icon: 'restore', fields: { type, id } });
  const meta = (x: { deleted_at: string; deleted_by_name: string | null }) => html`<small class="muted">supprimé ${fmtDateTime(x.deleted_at)}${x.deleted_by_name ? ` par ${x.deleted_by_name}` : ''} · ${badge(remaining(x.deleted_at), 'amber')}</small>`;
  const total = folders.length + items.length + files.length;
  const body = html`
    ${pageHeader('Corbeille', { subtitle: `Les éléments supprimés sont conservés ${trashDays()} jours, puis effacés définitivement avec leurs fichiers.`,
      actions: lib.librarian && total ? html`<form method="post" action="/corbeille/vider" class="inline" data-confirm="Vider toute la corbeille ? Tout son contenu sera effacé définitivement, fichiers compris. Action irréversible.">${csrf(req)}<button class="btn btn-danger" type="submit">${icon('trash')}Vider la corbeille</button></form>` : '' })}
    ${!total ? html`<div class="card">${empty('La corbeille est vide', 'Rien n’a été supprimé récemment.', undefined, 'trash')}</div>` : ''}
    ${folders.length ? card(html`Dossiers <span class="muted small">${folders.length}</span>`, html`<ul class="list">${folders.map((f) => html`<li>
        <span class="cell-main">${folderIcon(f)}<span><strong>${f.name}</strong>${meta(f)}</span></span>
        <span class="actions">${restoreBtn('folder', f.id)}${purgeBtn('folder', f.id, f.name)}</span></li>`)}</ul>`) : ''}
    ${items.length ? card(html`Éléments <span class="muted small">${items.length}</span>`, html`<ul class="list">${items.map((i) => html`<li>
        <span class="cell-main">${kindIcon(i.kind)}<span><strong>${i.title}</strong><small class="muted">${KINDS[i.kind].label} · ${lib.pathLabel(i.folder_id)}</small>${meta(i)}</span></span>
        <span class="actions">${restoreBtn('item', i.id)}${purgeBtn('item', i.id, i.title)}</span></li>`)}</ul>`) : ''}
    ${files.length ? card(html`Fichiers <span class="muted small">${files.length}</span>`, html`<ul class="list">${files.map((f) => html`<li>
        <span class="cell-main">${icon('file', 'icon file-ico')}<span><strong>${f.original_name}</strong><small class="muted">${fmtBytes(f.size_bytes)} · dans <a href="/elements/${f.item_id}">${f.title}</a></small>${meta(f)}</span></span>
        <span class="actions">${restoreBtn('file', f.id)}${purgeBtn('file', f.id, f.original_name)}</span></li>`)}</ul>`) : ''}`;
  res.send(appPage(req, res, 'Corbeille', body));
});

async function findInTrash(req: Request, type: string, id: number) {
  const { folders, items, files } = await trashContent(req);
  const found = type === 'folder' ? folders.find((x) => x.id === id) : type === 'item' ? items.find((x) => x.id === id) : type === 'file' ? files.find((x) => x.id === id) : undefined;
  if (!found) throw new NotFoundError('Élément de la corbeille');
  return found;
}

r.post('/corbeille/restaurer', async (req, res) => {
  const f = new Form(req.body);
  const type = f.raw('type');
  const id = idParam(f.raw('id'));
  const x = await findInTrash(req, type, id);
  if (type === 'folder') {
    try {
      await run('UPDATE folders SET deleted_at = NULL, deleted_by = NULL, updated_at = ?, updated_by = ? WHERE id = ?', sqlNow(), req.user!.id, id);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new BadRequestError('Un dossier du même nom existe déjà à cet emplacement : renommez-le avant de restaurer celui-ci.');
      throw e;
    }
  } else if (type === 'item') {
    await run('UPDATE items SET deleted_at = NULL, deleted_by = NULL, updated_at = ?, updated_by = ? WHERE id = ?', sqlNow(), req.user!.id, id);
  } else {
    await run('UPDATE files SET deleted_at = NULL, deleted_by = NULL WHERE id = ?', id);
  }
  await audit(req, `${type}.restore`, type === 'file' ? 'item' : type, type === 'file' ? (x as TFile).item_id : id, type === 'file' ? { file: id } : undefined);
  flash(res, 'success', 'Restauré.');
  res.redirect(type === 'folder' ? `/dossiers/${id}` : type === 'item' ? `/elements/${id}` : `/elements/${(x as TFile).item_id}`);
});

r.post('/corbeille/purger', async (req, res) => {
  if (!req.lib!.librarian) throw new ForbiddenError();
  const f = new Form(req.body);
  const type = f.raw('type');
  const id = idParam(f.raw('id'));
  const x = await findInTrash(req, type, id);
  const table = type === 'folder' ? 'folders' : type === 'item' ? 'items' : 'files';
  await purge(table, [id]);
  await audit(req, `${type}.purge`, type === 'file' ? 'item' : type, type === 'file' ? (x as TFile).item_id : id, { name: 'name' in x ? x.name : 'title' in x ? x.title : (x as TFile).original_name });
  flash(res, 'success', 'Supprimé définitivement. Les fichiers sont effacés du stockage.');
  res.redirect('/corbeille');
});

r.post('/corbeille/vider', async (req, res) => {
  if (!req.lib!.librarian) throw new ForbiddenError();
  const { folders, items, files } = await trashContent(req);
  const n = (await purge('folders', folders.map((x) => x.id))) + (await purge('items', items.map((x) => x.id))) + (await purge('files', files.map((x) => x.id)));
  await audit(req, 'trash.empty', 'trash', null, { folders: folders.length, items: items.length, files: files.length });
  flash(res, 'success', `${n} élément(s) supprimé(s) définitivement.`);
  res.redirect('/corbeille');
});

export default r;
