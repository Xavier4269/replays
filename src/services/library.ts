import { config } from '../config.ts';
import { all, get, run, setting, tx } from '../db/index.ts';
import { ForbiddenError, NotFoundError, type User } from '../lib/auth.ts';
import { sqlNow } from '../lib/format.ts';
import { queueEmail } from '../lib/mailer.ts';
import { deleteObjects } from '../lib/storage.ts';
import { Access, idList, loadFolders, loadGrants, type Level } from './access.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type Kind = 'reunion' | 'video' | 'audio' | 'enregistrement' | 'compte_rendu' | 'note' | 'document';
export const KINDS: Record<Kind, { label: string; icon: string; tone: string; hint: string }> = {
  reunion: { label: 'Réunion', icon: 'users', tone: 'violet', hint: 'Replay vidéo, audio, compte rendu et notes d’une réunion.' },
  video: { label: 'Vidéo', icon: 'video', tone: 'blue', hint: 'Conférence, formation, présentation filmée…' },
  audio: { label: 'Audio', icon: 'mic', tone: 'green', hint: 'Podcast, intervention, message vocal…' },
  enregistrement: { label: 'Enregistrement', icon: 'record', tone: 'red', hint: 'Enregistrement brut d’un appel ou d’une séance.' },
  compte_rendu: { label: 'Compte rendu', icon: 'file', tone: 'amber', hint: 'Procès-verbal ou compte rendu (rédigé ici ou en PDF).' },
  note: { label: 'Note', icon: 'edit', tone: 'gray', hint: 'Note rédigée directement dans la bibliothèque.' },
  document: { label: 'Document', icon: 'book', tone: 'gray', hint: 'Tout autre document : rapport, support, tableau…' },
};
export const KIND_KEYS = Object.keys(KINDS) as Kind[];

export interface Item {
  id: number;
  folder_id: number;
  kind: Kind;
  title: string;
  description: string | null;
  body: string;
  meeting_date: string | null;
  meeting_time: string | null;
  location: string | null;
  participants: string | null;
  tags: string[];
  status: 'publie' | 'brouillon';
  downloadable: number;
  pinned: number;
  created_by: number | null;
  updated_by: number | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  deleted_at: string | null;
}

export interface FileRow {
  id: number;
  item_id: number;
  storage_key: string;
  original_name: string;
  label: string | null;
  ext: string;
  mime: string;
  media: 'video' | 'audio' | 'document' | 'image';
  size_bytes: number;
  duration_seconds: number | null;
  status: 'pending' | 'ready' | 'failed';
  position: number;
  uploaded_by: number | null;
  created_at: string;
  ready_at: string | null;
  deleted_at: string | null;
}

export const ITEM_COLUMNS = `i.id, i.folder_id, i.kind, i.title, i.description, i.body, i.meeting_date, i.meeting_time, i.location, i.participants,
  i.tags, i.status, i.downloadable, i.pinned, i.created_by, i.updated_by, i.created_at, i.updated_at, i.published_at, i.deleted_at`;

/** Colonnes légères pour les listes (sans le texte des notes). */
export const ITEM_LIST_COLUMNS = `i.id, i.folder_id, i.kind, i.title, i.description, i.meeting_date, i.meeting_time, i.tags, i.status, i.pinned,
  i.created_at, i.updated_at, i.created_by, length(i.body) AS body_length,
  (SELECT COUNT(*) FROM files f WHERE f.item_id = i.id AND f.status = 'ready' AND f.deleted_at IS NULL) AS file_count,
  (SELECT COALESCE(SUM(f.size_bytes), 0) FROM files f WHERE f.item_id = i.id AND f.status = 'ready' AND f.deleted_at IS NULL) AS total_size,
  (SELECT MAX(f.duration_seconds) FROM files f WHERE f.item_id = i.id AND f.status = 'ready' AND f.deleted_at IS NULL) AS duration,
  (SELECT string_agg(DISTINCT f.media, ',') FROM files f WHERE f.item_id = i.id AND f.status = 'ready' AND f.deleted_at IS NULL) AS medias`;

export type ItemListRow = Pick<Item, 'id' | 'folder_id' | 'kind' | 'title' | 'description' | 'meeting_date' | 'meeting_time' | 'tags' | 'status' | 'pinned' | 'created_at' | 'updated_at' | 'created_by'> & {
  body_length: number; file_count: number; total_size: number; duration: number | null; medias: string | null;
};

// ---------------------------------------------------------------------------
// Visibilité des éléments
// ---------------------------------------------------------------------------
/**
 * Condition SQL des éléments visibles par la personne : dans un dossier accessible, hors corbeille,
 * et publiés (les brouillons ne sont visibles que des contributeurs du dossier et de leur auteur).
 */
export function visibleItems(lib: Access, alias = 'i'): { where: string; params: (string | number)[] } {
  return {
    where: `${alias}.deleted_at IS NULL AND ${alias}.folder_id = ANY(string_to_array(?, ',')::bigint[])
      AND (${alias}.status = 'publie' OR ${alias}.folder_id = ANY(string_to_array(?, ',')::bigint[]) OR ${alias}.created_by = ?)`,
    params: [idList(lib.idsWith(1)), idList(lib.idsWith(2)), lib.user.id],
  };
}

/** Élément accessible en lecture (sinon 404 : on ne révèle pas l'existence d'un élément interdit). */
export async function loadItem(lib: Access, id: number): Promise<{ item: Item; level: Level }> {
  const item = id ? await get<Item>(`SELECT ${ITEM_COLUMNS} FROM items i WHERE i.id = ?`, id) : undefined;
  if (!item || item.deleted_at) throw new NotFoundError('Élément');
  const level = lib.level(item.folder_id);
  if (level < 1) throw new NotFoundError('Élément');
  if (item.status === 'brouillon' && level < 2 && item.created_by !== lib.user.id) throw new NotFoundError('Élément');
  return { item, level };
}

/** Modifier un élément : gestion du dossier, ou contribution et auteur de l'élément. */
export const canEditItem = (lib: Access, item: Pick<Item, 'folder_id' | 'created_by'>): boolean =>
  lib.can(item.folder_id, 3) || (lib.can(item.folder_id, 2) && item.created_by === lib.user.id);

export function assertEdit(lib: Access, item: Pick<Item, 'folder_id' | 'created_by'>): void {
  if (!canEditItem(lib, item)) throw new ForbiddenError();
}

export async function itemFiles(itemId: number, includePending = false): Promise<FileRow[]> {
  return all<FileRow>(
    `SELECT * FROM files WHERE item_id = ? AND deleted_at IS NULL ${includePending ? "AND status <> 'failed'" : "AND status = 'ready'"} ORDER BY position, id`,
    itemId,
  );
}

/** Fichier prêt et accessible, avec son élément. */
export async function loadFile(lib: Access, id: number): Promise<{ file: FileRow; item: Item; level: Level }> {
  const file = id ? await get<FileRow>('SELECT * FROM files WHERE id = ?', id) : undefined;
  if (!file || file.deleted_at) throw new NotFoundError('Fichier');
  const { item, level } = await loadItem(lib, file.item_id);
  return { file, item, level };
}

// ---------------------------------------------------------------------------
// Corbeille : suppression réversible, purge automatique après N jours
// ---------------------------------------------------------------------------
export const trashDays = (): number => Math.min(365, Math.max(1, Number(setting('trash_days')) || 30));

export async function trashFolder(userId: number, folderId: number): Promise<void> {
  await run('UPDATE folders SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL', sqlNow(), userId, folderId);
}

export async function trashItem(userId: number, itemId: number): Promise<void> {
  await run('UPDATE items SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL', sqlNow(), userId, itemId);
}

export async function trashFile(userId: number, fileId: number): Promise<void> {
  await run('UPDATE files SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL', sqlNow(), userId, fileId);
}

/** Suppression définitive (seul chemin autorisé par la base : app.purge activé dans la transaction). */
export async function purge(table: 'folders' | 'items' | 'files', ids: number[]): Promise<number> {
  if (!ids.length) return 0;
  return tx(async () => {
    await run("SELECT set_config('app.purge', 'on', true)");
    const r = await run(`DELETE FROM ${table} WHERE id = ANY(string_to_array(?, ',')::bigint[])`, idList(ids));
    return r.changes;
  });
}

/** Purge de la corbeille au-delà du délai de conservation, et des envois abandonnés depuis 24 h. */
export async function purgeExpired(): Promise<{ folders: number; items: number; files: number; uploads: number }> {
  const cutoff = sqlNow(-trashDays() * 86_400_000);
  const ids = async (q: string, ...p: string[]) => (await all<{ id: number }>(q, ...p)).map((r) => r.id);
  // Les dossiers les plus hauts suffisent : leur contenu part en cascade
  const folders = await purge('folders', await ids('SELECT id FROM folders WHERE deleted_at IS NOT NULL AND deleted_at < ?', cutoff));
  const items = await purge('items', await ids('SELECT id FROM items WHERE deleted_at IS NOT NULL AND deleted_at < ?', cutoff));
  const files = await purge('files', await ids('SELECT id FROM files WHERE deleted_at IS NOT NULL AND deleted_at < ?', cutoff));
  const uploads = await purge('files', await ids("SELECT id FROM files WHERE status <> 'ready' AND created_at < ?", sqlNow(-24 * 3600_000)));
  return { folders, items, files, uploads };
}

/** Efface du stockage les objets des fichiers supprimés définitivement (file alimentée par la base). */
export async function processStorageDeletions(): Promise<{ deleted: number; errors: number }> {
  const rows = await all<{ id: number; storage_key: string }>('SELECT id, storage_key FROM storage_deletions WHERE attempts < 10 ORDER BY id LIMIT 500');
  if (!rows.length) return { deleted: 0, errors: 0 };
  try {
    await deleteObjects(rows.map((r) => r.storage_key));
    await run('DELETE FROM storage_deletions WHERE id = ANY(string_to_array(?, \',\')::bigint[])', idList(rows.map((r) => r.id)));
    return { deleted: rows.length, errors: 0 };
  } catch (e) {
    await run("UPDATE storage_deletions SET attempts = attempts + 1, last_error = ? WHERE id = ANY(string_to_array(?, ',')::bigint[])",
      String((e as Error).message).slice(0, 500), idList(rows.map((r) => r.id)));
    return { deleted: 0, errors: rows.length };
  }
}

// ---------------------------------------------------------------------------
// Abonnements : e-mail aux abonnés du dossier (ou d'un dossier parent) qui y ont accès
// ---------------------------------------------------------------------------
export async function notifySubscribers(actor: User, item: Pick<Item, 'id' | 'folder_id' | 'title' | 'kind' | 'description' | 'status'>): Promise<number> {
  if (item.status !== 'publie') return 0;
  const folders = await loadFolders();
  const byId = new Map(folders.map((f) => [f.id, f]));
  const chain: number[] = [];
  for (let cur: number | null = item.folder_id, i = 0; cur !== null && i < 40; i++) {
    chain.push(cur);
    cur = byId.get(cur)?.parent_id ?? null;
  }
  const subs = await all<{ id: number; email: string; name: string; role: User['role'] }>(
    `SELECT DISTINCT u.id, u.email, u.name, u.role FROM folder_subscriptions s JOIN users u ON u.id = s.user_id
     WHERE s.folder_id = ANY(string_to_array(?, ',')::bigint[]) AND u.status = 'active' AND u.notify_email = 1 AND u.id <> ?`,
    idList(chain), actor.id,
  );
  let sent = 0;
  for (const u of subs) {
    const lib = new Access(u, folders, await loadGrants(u.id));
    if (!lib.can(item.folder_id, 1)) continue; // jamais d'e-mail sur un dossier devenu inaccessible
    await queueEmail({
      to: u.email,
      kind: 'subscription',
      userId: u.id,
      subject: `Nouveau dans « ${lib.pathLabel(item.folder_id)} » : ${item.title}`,
      text: `Bonjour ${u.name},\n\n${actor.name} a ajouté « ${item.title} » (${KINDS[item.kind].label.toLowerCase()}) dans le dossier « ${lib.pathLabel(item.folder_id)} ».${item.description ? `\n\n${item.description}` : ''}\n\nConsulter : ${config.baseUrl}/elements/${item.id}\n\nVous recevez ce message car vous suivez ce dossier. Pour ne plus le suivre : ${config.baseUrl}/dossiers/${item.folder_id}`,
    });
    sent++;
  }
  return sent;
}
