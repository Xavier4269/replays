import { Router, type Request, type Response } from 'express';
import { createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { config, storageReady, storageRemote } from '../config.ts';
import { get, run, scalar, setting, tx } from '../db/index.ts';
import { audit, BadRequestError, flash, ForbiddenError, logAccess, NotFoundError, rateLimited } from '../lib/auth.ts';
import { allowedExt, cleanFileName, FILE_TYPES, newStorageKey, signatureMatches } from '../lib/files.ts';
import { parseClock, sqlNow } from '../lib/format.ts';
import { createUploadTicket, localPath, readHead, signedReadUrl, verifyLocalSig } from '../lib/storage.ts';
import { Form, idParam } from '../lib/validate.ts';
import { assertEdit, canEditItem, loadFile, loadItem, notifySubscribers, purge, trashFile, type FileRow } from '../services/library.ts';
import { MEDIA_KINDS } from './items.ts';

/**
 * Fichiers : envoi direct vers le stockage (le serveur ne voit jamais le contenu), vérification
 * après envoi (taille et signature binaire), lecture et téléchargement par liens signés temporaires,
 * chapitres, libellés, corbeille. Chaque accès est contrôlé ici puis journalisé.
 */
const r = Router();

const TUS_CHUNK = 6 * 1024 * 1024; // taille de bloc imposée par Supabase pour l'envoi reprenable
const maxBytes = () => Math.max(1, Number(setting('max_upload_mb')) || 2048) * 1024 * 1024;
const wantsJson = (req: Request) => String(req.headers.accept || '').includes('application/json');

/** Fichier en cours d'envoi, modifiable par la personne (son envoi, ou droits de modification de l'élément). */
async function pendingFile(req: Request, id: number): Promise<{ file: FileRow; item: Awaited<ReturnType<typeof loadItem>>['item'] }> {
  const file = id ? await get<FileRow>('SELECT * FROM files WHERE id = ?', id) : undefined;
  if (!file || file.deleted_at) throw new NotFoundError('Fichier');
  const { item } = await loadItem(req.lib!, file.item_id);
  assertEdit(req.lib!, item);
  if (file.uploaded_by !== req.user!.id && !req.lib!.can(item.folder_id, 3)) throw new ForbiddenError();
  return { file, item };
}

// ---------------------------------------------------------------------------
// Envoi : préparer → (navigateur → stockage) → terminer
// ---------------------------------------------------------------------------
r.post('/api/fichiers/preparer', async (req, res) => {
  const lib = req.lib!;
  const f = new Form(req.body);
  const { item } = await loadItem(lib, idParam(f.raw('item')));
  assertEdit(lib, item);
  if (!storageReady()) throw Object.assign(new Error('Stockage des fichiers non configuré (SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY).'), { status: 503 });
  if (await rateLimited(`upload:${req.user!.id}`, 300, 3600_000)) throw Object.assign(new Error('Trop d’envois en une heure : patientez un peu.'), { status: 429 });
  const name = cleanFileName(f.raw('name').slice(0, 400));
  const ext = allowedExt(name);
  if (!ext) throw new BadRequestError(`« ${name} » : type de fichier non accepté.`);
  const size = Number(f.raw('size'));
  if (!Number.isSafeInteger(size) || size < 1) throw new BadRequestError(`« ${name} » : fichier vide ou taille invalide.`);
  if (size > maxBytes()) throw new BadRequestError(`« ${name} » dépasse la taille maximale autorisée (${setting('max_upload_mb')} Mo).`);
  const type = FILE_TYPES[ext];

  // Reprise : même fichier, même élément, même personne, envoi commencé il y a moins de 20 h
  let file = await get<FileRow>(
    "SELECT * FROM files WHERE item_id = ? AND uploaded_by = ? AND original_name = ? AND size_bytes = ? AND status = 'pending' AND deleted_at IS NULL AND created_at > ? ORDER BY id DESC LIMIT 1",
    item.id, req.user!.id, name, size, sqlNow(-20 * 3600_000),
  );
  if (!file) {
    const position = (await scalar<number>('SELECT COALESCE(MAX(position), -1) + 1 FROM files WHERE item_id = ?', item.id)) ?? 0;
    const id = (await run(
      "INSERT INTO files (item_id, storage_key, original_name, ext, mime, media, size_bytes, status, position, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
      item.id, newStorageKey(item.id, ext), name, ext, type.mime, type.media, size, position, req.user!.id,
    )).id;
    file = (await get<FileRow>('SELECT * FROM files WHERE id = ?', id))!;
  }
  const ticket = await createUploadTicket(file.storage_key, file.mime, file.id);
  res.json({ fileId: file.id, name, size, media: type.media, ticket, chunkSize: TUS_CHUNK });
});

r.post('/api/fichiers/:id/renouveler', async (req, res) => {
  const { file } = await pendingFile(req, idParam(req.params.id));
  if (file.status !== 'pending') throw new BadRequestError('Cet envoi est déjà terminé.');
  res.json({ fileId: file.id, ticket: await createUploadTicket(file.storage_key, file.mime, file.id), chunkSize: TUS_CHUNK });
});

r.post('/api/fichiers/:id/terminer', async (req, res) => {
  const { file, item } = await pendingFile(req, idParam(req.params.id));
  if (file.status === 'ready') return void res.json({ ok: true });
  if (file.status !== 'pending') throw new BadRequestError('Cet envoi a été refusé ou abandonné.');
  const info = await readHead(file.storage_key);
  if (!info) throw Object.assign(new Error('Le fichier n’est pas (encore) arrivé dans le stockage : relancez l’envoi.'), { status: 409 });
  const reject = async (reason: string) => {
    await run("UPDATE files SET status = 'failed' WHERE id = ?", file.id);
    await purge('files', [file.id]); // l'objet est effacé du stockage par la file de suppression
    await audit(req, 'file.rejected', 'item', item.id, { file: file.id, name: file.original_name, reason });
    throw new BadRequestError(`« ${file.original_name} » refusé : ${reason}`);
  };
  if (info.size !== Number(file.size_bytes)) await reject(`taille reçue (${info.size} o) différente de la taille annoncée (${file.size_bytes} o). Réessayez.`);
  if (!signatureMatches(file.ext, info.head)) await reject(`le contenu ne correspond pas à un fichier .${file.ext} valide.`);
  const d = Number(new Form(req.body).raw('duration'));
  const duration = Number.isFinite(d) && d > 0 && d <= 604_800 ? Math.round(d) : null;
  const first = await tx(async () => {
    const before = await scalar<number>("SELECT COUNT(*) FROM files WHERE item_id = ? AND status = 'ready' AND deleted_at IS NULL", item.id);
    await run("UPDATE files SET status = 'ready', ready_at = ?, duration_seconds = COALESCE(?, duration_seconds) WHERE id = ? AND status = 'pending'", sqlNow(), duration, file.id);
    return before === 0;
  });
  await run('UPDATE items SET updated_at = ?, updated_by = ? WHERE id = ?', sqlNow(), req.user!.id, item.id);
  await audit(req, 'file.upload', 'item', item.id, { file: file.id, name: file.original_name, size: file.size_bytes });
  if (first && MEDIA_KINDS.includes(item.kind)) await notifySubscribers(req.user!, item);
  res.json({ ok: true });
});

r.post('/fichiers/:id/abandonner', async (req, res) => {
  const { file, item } = await pendingFile(req, idParam(req.params.id));
  if (file.status === 'ready') throw new BadRequestError('Ce fichier est complet : utilisez la corbeille.');
  await purge('files', [file.id]);
  if (wantsJson(req)) return void res.json({ ok: true });
  flash(res, 'success', 'Envoi abandonné.');
  res.redirect(`/elements/${item.id}#depot`);
});

// ---------------------------------------------------------------------------
// Lecture, ouverture, téléchargement : liens signés temporaires, après contrôle des droits
// ---------------------------------------------------------------------------
async function readable(req: Request, id: number) {
  const x = await loadFile(req.lib!, id);
  if (x.file.status !== 'ready') throw new NotFoundError('Fichier');
  return x;
}

const noStore = (res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
};

r.get('/fichiers/:id/lecture', async (req, res) => {
  const { file, item } = await readable(req, idParam(req.params.id));
  if (file.media !== 'video' && file.media !== 'audio') throw new BadRequestError('Ce fichier ne se lit pas dans le lecteur.');
  const url = await signedReadUrl(file.storage_key, config.storage.mediaTtlSec);
  await logAccess(req, 'play', item.id, file.id);
  noStore(res);
  res.json({ url, expiresIn: config.storage.mediaTtlSec, mime: file.mime });
});

r.get('/fichiers/:id/ouvrir', async (req, res) => {
  const { file, item } = await readable(req, idParam(req.params.id));
  const url = await signedReadUrl(file.storage_key, config.storage.openTtlSec);
  await logAccess(req, 'open', item.id, file.id);
  noStore(res);
  res.redirect(302, url);
});

r.get('/fichiers/:id/telecharger', async (req, res) => {
  const lib = req.lib!;
  const { file, item } = await readable(req, idParam(req.params.id));
  if (!item.downloadable && !canEditItem(lib, item)) throw new ForbiddenError('Le téléchargement de cet élément n’est pas autorisé : lecture en ligne uniquement.');
  const url = await signedReadUrl(file.storage_key, config.storage.openTtlSec, file.original_name);
  await logAccess(req, 'download', item.id, file.id);
  noStore(res);
  res.redirect(302, url);
});

// ---------------------------------------------------------------------------
// Chapitres, libellé, corbeille
// ---------------------------------------------------------------------------
/** « 1:02:03 Titre » par ligne -> chapitres (au plus 200, triés, sans doublon de temps). */
export function parseChapters(text: string): { at: number; title: string }[] {
  const out = new Map<number, string>();
  for (const line of text.split(/\r?\n/).slice(0, 400)) {
    const m = /^\s*\[?(\d{1,3}(?::\d{1,2}){0,2})\]?(?:\s*[-–—:.]\s*|\s+)(.+?)\s*$/.exec(line);
    if (!m) continue;
    const at = parseClock(m[1]);
    const title = [...m[2].replace(/[\u0000-\u001f\u007f]/g, '')].slice(0, 200).join('');
    if (at === null || at > 604_800 || !title) continue;
    out.set(at, title);
  }
  return [...out].sort((a, b) => a[0] - b[0]).slice(0, 200).map(([at, title]) => ({ at, title }));
}

r.post('/fichiers/:id/chapitres', async (req, res) => {
  const lib = req.lib!;
  const { file, item } = await loadFile(lib, idParam(req.params.id));
  assertEdit(lib, item);
  if (file.media !== 'video' && file.media !== 'audio') throw new BadRequestError('Chapitres réservés aux vidéos et audios.');
  const list = parseChapters(new Form(req.body).raw('chapters').slice(0, 20000));
  await tx(async () => {
    await run('DELETE FROM chapters WHERE file_id = ?', file.id);
    for (const c of list) await run('INSERT INTO chapters (file_id, at_seconds, title) VALUES (?, ?, ?)', file.id, c.at, c.title);
  });
  await audit(req, 'file.chapters', 'item', item.id, { file: file.id, count: list.length });
  flash(res, 'success', list.length ? `${list.length} chapitre(s) enregistré(s).` : 'Chapitres effacés.');
  res.redirect(`/elements/${item.id}#lecture`);
});

r.post('/fichiers/:id/renommer', async (req, res) => {
  const lib = req.lib!;
  const { file, item } = await loadFile(lib, idParam(req.params.id));
  assertEdit(lib, item);
  const f = new Form(req.body);
  await run('UPDATE files SET label = ?, position = ? WHERE id = ?', f.text('label', { max: 120 }), f.int('position', { min: 0, max: 999 }) ?? file.position, file.id);
  flash(res, 'success', 'Fichier mis à jour.');
  res.redirect(`/elements/${item.id}`);
});

r.post('/fichiers/:id/supprimer', async (req, res) => {
  const lib = req.lib!;
  const { file, item } = await loadFile(lib, idParam(req.params.id));
  assertEdit(lib, item);
  await trashFile(req.user!.id, file.id);
  await audit(req, 'file.trash', 'item', item.id, { file: file.id, name: file.original_name });
  flash(res, 'success', `« ${file.original_name} » a été mis à la corbeille.`);
  res.redirect(`/elements/${item.id}`);
});

// ---------------------------------------------------------------------------
// Stockage local (développement uniquement, sans Supabase) : mêmes contrôles, liens signés HMAC
// ---------------------------------------------------------------------------
r.put('/stockage-local/envoi/:id', async (req, res) => {
  if (storageRemote() || config.onVercel) throw new NotFoundError('Page');
  const id = idParam(req.params.id);
  if (!verifyLocalSig('put', String(id), req.query.exp, req.query.sig)) throw new ForbiddenError('Lien d’envoi invalide ou expiré.');
  const { file } = await pendingFile(req, id);
  if (file.status !== 'pending') throw new BadRequestError('Envoi déjà terminé.');
  const dest = localPath(file.storage_key);
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  let received = 0;
  const limit = Number(file.size_bytes);
  const guard = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.length;
      cb(received > limit ? new Error('Taille annoncée dépassée') : null, chunk);
    },
  });
  try {
    await pipeline(req, guard, createWriteStream(tmp, { mode: 0o600 }));
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new BadRequestError(`Envoi interrompu : ${(e as Error).message}`);
  }
  res.json({ ok: true, received });
});

r.get(/^\/stockage-local\/lecture\/(items\/\d+\/[0-9a-f-]{36}\.[a-z0-9]{1,8})$/, (req, res) => {
  if (storageRemote() || config.onVercel) throw new NotFoundError('Page');
  const key = String((req.params as Record<string, string>)[0]);
  const dl = typeof req.query.dl === 'string' ? req.query.dl : '';
  if (!verifyLocalSig('get', key + dl, req.query.exp, req.query.sig)) throw new ForbiddenError('Lien expiré : rechargez la page.');
  const ext = key.split('.').pop()!;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', FILE_TYPES[ext]?.mime ?? 'application/octet-stream');
  if (dl) res.attachment(cleanFileName(dl));
  res.sendFile(localPath(key), { dotfiles: 'deny', headers: { 'Content-Type': FILE_TYPES[ext]?.mime ?? 'application/octet-stream' } });
});

export default r;
