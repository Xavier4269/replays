import { Router, type Request, type Response } from 'express';
import { storageReady } from '../config.ts';
import { all, get, run, scalar, setting } from '../db/index.ts';
import { audit, BadRequestError, flash, ForbiddenError, logAccess, NotFoundError } from '../lib/auth.ts';
import { ACCEPT_ATTR } from '../lib/files.ts';
import { fmtBytes, fmtClock, fmtDateTime, fmtDuration, fmtMeetingDate, sqlNow, timeAgo } from '../lib/format.ts';
import { html, raw } from '../lib/html.ts';
import { renderMarkdown } from '../lib/markdown.ts';
import { Form, idParam } from '../lib/validate.ts';
import { LEVEL_LABELS } from '../services/access.ts';
import {
  assertEdit, canEditItem, itemFiles, KIND_KEYS, KINDS, loadItem, notifySubscribers, trashItem,
  type FileRow, type Item, type Kind,
} from '../services/library.ts';
import { appPage } from '../views/layout.ts';
import { kindBadge, kindIcon } from '../views/library.ts';
import {
  badge, btn, card, checkbox, csrf, editor, empty, field, folderIcon, formErrors, icon, input, pageHeader, postBtn, radio, select, textarea,
} from '../views/ui.ts';

const r = Router();

const MEDIA_KINDS: Kind[] = ['reunion', 'video', 'audio', 'enregistrement'];
const bodyLabel = (kind: Kind) => (kind === 'compte_rendu' ? 'Compte rendu' : kind === 'note' ? 'Note' : 'Notes');

// ---------------------------------------------------------------------------
// Formulaire (création / modification)
// ---------------------------------------------------------------------------
function itemForm(req: Request, res: Response, it: Partial<Item>, errors: Record<string, string> = {}): string {
  const lib = req.lib!;
  const isNew = !it.id;
  const kind = (it.kind ?? 'reunion') as Kind;
  const folders = lib.options(2);
  const folder = it.folder_id ? lib.folder(it.folder_id) : undefined;
  return appPage(req, res, isNew ? 'Ajouter' : it.title ?? 'Élément', html`
    ${pageHeader(isNew ? 'Ajouter à la bibliothèque' : `Modifier « ${it.title} »`, {
      crumbs: folder ? [['Bibliothèque', '/'], ...[...lib.crumbs(folder.id), folder].map((x) => [x.name, `/dossiers/${x.id}`] as [string, string])] : [['Bibliothèque', '/']],
      subtitle: isNew ? 'Créez la fiche, puis ajoutez les fichiers (vidéo, audio, PDF…) sur la page suivante.' : undefined,
    })}
    ${formErrors(errors)}
    <form method="post" action="${isNew ? '/elements/nouveau' : `/elements/${it.id}/modifier`}" class="stack">${csrf(req)}
      ${card('Type', html`<div class="kind-picks">${KIND_KEYS.map((k) => html`<label class="kind-pick"><input type="radio" name="kind" value="${k}" ${kind === k ? raw('checked') : ''}>
        <span>${kindIcon(k)}<strong>${KINDS[k].label}</strong><small>${KINDS[k].hint}</small></span></label>`)}</div>`)}
      <div class="grid-2-1">
        <div class="stack">
          ${card('Description', html`<div class="stack">
            ${field('Titre', input('title', it.title, { required: true, maxlength: 200, autofocus: isNew, placeholder: 'Ex. : Assemblée générale ordinaire 2026' }), { required: true, error: errors.title })}
            <div class="grid-3">
              ${field('Date', input('meeting_date', it.meeting_date, { type: 'date' }), { error: errors.meeting_date, hint: 'Date de la réunion ou du document.' })}
              ${field('Heure', input('meeting_time', it.meeting_time, { type: 'time' }), { error: errors.meeting_time })}
              ${field('Lieu', input('location', it.location, { maxlength: 200, placeholder: 'Salle, visioconférence…' }), { error: errors.location })}
            </div>
            ${field('Résumé', textarea('description', it.description, 2, 2000, { placeholder: 'En deux lignes : de quoi s’agit-il ?' }), { error: errors.description })}
            ${field('Participants', textarea('participants', it.participants, 2, 2000, { placeholder: 'Noms des participants, séparés par des virgules' }), { error: errors.participants })}
            ${field('Mots-clés', input('tags', (it.tags ?? []).join(', '), { maxlength: 900, placeholder: 'budget, assemblée générale, projet X' }), { error: errors.tags, hint: 'Séparés par des virgules (20 maximum).' })}
          </div>`)}
          ${card(html`${bodyLabel(kind)} <span class="muted small">rédigé(e) ici, facultatif</span>`, html`
            ${editor('body', it.body, { rows: 14, max: 200000, placeholder: 'Ordre du jour, décisions, actions à mener… (Markdown : **gras**, - listes, # titres)' })}
            ${errors.body ? html`<span class="field-error">${errors.body}</span>` : ''}
            <p class="muted small" style="margin-top:8px">Chaque modification est conservée : vous pourrez consulter et restaurer les versions précédentes.</p>`)}
        </div>
        <aside class="stack">
          ${card('Emplacement et diffusion', html`<div class="stack">
            ${field('Dossier', select('folder_id', folders, it.folder_id ?? '', { empty: '— Choisir un dossier —', required: true }), { required: true, error: errors.folder_id, hint: 'Les accès du dossier s’appliquent à cet élément.' })}
            ${radio('status', 'publie', (it.status ?? 'publie') === 'publie', 'Publié', 'Visible par toutes les personnes qui ont accès au dossier. Les abonnés sont prévenus.')}
            ${radio('status', 'brouillon', it.status === 'brouillon', 'Brouillon', 'Visible seulement par les contributeurs du dossier.')}
            ${checkbox('downloadable', it.downloadable ?? 1, 'Téléchargement autorisé', 'Sinon, lecture et consultation en ligne uniquement.')}
            ${it.folder_id && lib.can(it.folder_id, 3) || (isNew && lib.librarian) ? checkbox('pinned', it.pinned, 'Épingler en tête du dossier') : ''}
          </div>`)}
          <div class="form-actions"><button class="btn btn-primary" type="submit">${isNew ? 'Créer et ajouter des fichiers' : 'Enregistrer'}</button>
            <a class="btn btn-ghost" href="${isNew ? (it.folder_id ? `/dossiers/${it.folder_id}` : '/') : `/elements/${it.id}`}">Annuler</a></div>
        </aside>
      </div>
    </form>`, { activeFolder: it.folder_id ?? undefined });
}

function readItem(f: Form) {
  return {
    folder_id: idParam(f.raw('folder_id')),
    kind: (f.oneOf('kind', KIND_KEYS, { required: true }) ?? 'reunion') as Kind,
    title: f.text('title', { required: true, max: 200 }) ?? '',
    meeting_date: f.date('meeting_date'),
    meeting_time: f.time('meeting_time'),
    location: f.text('location', { max: 200 }),
    description: f.longText('description', { max: 2000 }),
    participants: f.longText('participants', { max: 2000 }),
    tags: f.tags('tags'),
    body: f.longText('body', { max: 200000 }) ?? '',
    status: (f.oneOf('status', ['publie', 'brouillon'] as const) ?? 'publie') as Item['status'],
    downloadable: f.bool('downloadable') ? 1 : 0,
    pinned: f.bool('pinned') ? 1 : 0,
  };
}

r.get('/elements/nouveau', (req, res) => {
  const lib = req.lib!;
  if (!lib.idsWith(2).length) throw new ForbiddenError('Aucun dossier ne vous est ouvert en contribution.');
  const folderId = idParam(req.query.dossier);
  const kind = KIND_KEYS.includes(String(req.query.type) as Kind) ? (String(req.query.type) as Kind) : 'reunion';
  res.send(itemForm(req, res, { folder_id: folderId && lib.can(folderId, 2) ? folderId : undefined, kind, downloadable: 1 }));
});

r.post('/elements/nouveau', async (req, res) => {
  const lib = req.lib!;
  if (!lib.idsWith(2).length) throw new ForbiddenError('Aucun dossier ne vous est ouvert en contribution.');
  const f = new Form(req.body);
  const v = readItem(f);
  if (!v.folder_id || !lib.can(v.folder_id, 2)) f.error('folder_id', 'Choisissez un dossier où vous pouvez contribuer.');
  if (!f.ok) return void res.status(400).send(itemForm(req, res, v, f.errors));
  const pinned = lib.can(v.folder_id, 3) ? v.pinned : 0;
  const id = (await run(
    `INSERT INTO items (folder_id, kind, title, description, body, meeting_date, meeting_time, location, participants, tags, status, downloadable, pinned, created_by, updated_by, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, string_to_array(?, ','), ?, ?, ?, ?, ?, ?)`,
    v.folder_id, v.kind, v.title, v.description, v.body, v.meeting_date, v.meeting_time, v.location, v.participants, v.tags.join(','),
    v.status, v.downloadable, pinned, req.user!.id, req.user!.id, v.status === 'publie' ? sqlNow() : null,
  )).id;
  await audit(req, 'item.create', 'item', id, { folder: v.folder_id, kind: v.kind, status: v.status });
  // Sans fichier à envoyer, on prévient tout de suite les abonnés ; sinon, après le premier fichier
  if (v.status === 'publie' && !MEDIA_KINDS.includes(v.kind)) await notifySubscribers(req.user!, { id, ...v });
  flash(res, 'success', MEDIA_KINDS.includes(v.kind) ? 'Fiche créée : ajoutez maintenant le replay, l’audio ou les documents.' : 'Élément créé.');
  res.redirect(`/elements/${id}${MEDIA_KINDS.includes(v.kind) ? '#fichiers' : ''}`);
});

// ---------------------------------------------------------------------------
// Page d'un élément : lecteur, documents, notes
// ---------------------------------------------------------------------------
function player(req: Request, file: FileRow, chapters: { at_seconds: number; title: string }[], canEdit: boolean, downloadable: boolean): unknown {
  const tag = file.media === 'video' ? 'video' : 'audio';
  return html`<div class="player player-${tag}" data-player data-file="${file.id}" data-duration="${file.duration_seconds ?? ''}">
    <div class="player-stage">
      <${raw(tag)} class="player-media" controls preload="none" playsinline ${downloadable ? '' : raw('controlslist="nodownload" disablepictureinpicture')}></${raw(tag)}>
      <button type="button" class="player-start" data-start>${icon('play')}<span>Lire${file.duration_seconds ? ` · ${fmtDuration(file.duration_seconds)}` : ''}</span></button>
    </div>
    <div class="player-bar">
      <span class="player-title">${icon(tag === 'video' ? 'video' : 'mic')}<strong>${file.label || file.original_name}</strong></span>
      <span class="player-tools">
        <button type="button" class="btn btn-ghost btn-sm" data-resume hidden></button>
        <label class="player-speed">Vitesse <select data-speed aria-label="Vitesse de lecture">${['0.75', '1', '1.25', '1.5', '1.75', '2'].map((s) => html`<option value="${s}" ${s === '1' ? raw('selected') : ''}>${s.replace('.', ',')}×</option>`)}</select></label>
      </span>
    </div>
    <p class="player-error flash flash-error" data-error hidden><span></span></p>
    ${chapters.length ? html`<ol class="chapters">${chapters.map((c) => html`<li><button type="button" data-seek="${c.at_seconds}"><code>${fmtClock(c.at_seconds)}</code><span>${c.title}</span></button></li>`)}</ol>` : ''}
    ${canEdit ? html`<details class="chapters-edit"><summary>${icon('list')}${chapters.length ? 'Modifier les chapitres' : 'Ajouter des chapitres (ordre du jour horodaté)'}</summary>
      <form method="post" action="/fichiers/${file.id}/chapitres" class="stack">${csrf(req)}
        ${textarea('chapters', chapters.map((c) => `${fmtClock(c.at_seconds)} ${c.title}`).join('\n'), 5, 8000, { placeholder: '0:00 Ouverture et accueil\n12:30 Approbation des comptes\n1:05:00 Questions diverses' })}
        <div><button class="btn btn-secondary btn-sm" type="submit">Enregistrer les chapitres</button> <span class="muted small">Une ligne par chapitre : temps (h:mm:ss) puis titre.</span></div>
      </form></details>` : ''}
  </div>`;
}

r.get('/elements/:id', async (req, res) => {
  const lib = req.lib!;
  const { item, level } = await loadItem(lib, idParam(req.params.id));
  const folder = lib.folder(item.folder_id)!;
  const edit = canEditItem(lib, item);
  const files = await itemFiles(item.id, edit);
  const ready = files.filter((f) => f.status === 'ready');
  const pending = files.filter((f) => f.status === 'pending');
  const medias = ready.filter((f) => f.media === 'video' || f.media === 'audio');
  const docs = ready.filter((f) => f.media === 'document' || f.media === 'image');
  const chapters = medias.length
    ? await all<{ file_id: number; at_seconds: number; title: string }>("SELECT file_id, at_seconds, title FROM chapters WHERE file_id = ANY(string_to_array(?, ',')::bigint[]) ORDER BY at_seconds", medias.map((m) => m.id).join(','))
    : [];
  const people = await all<{ id: number; name: string }>('SELECT id, name FROM users WHERE id = ANY(string_to_array(?, \',\')::bigint[])', [item.created_by, item.updated_by].filter(Boolean).join(',') || '0');
  const nameOf = (id: number | null) => people.find((p) => p.id === id)?.name ?? 'Compte supprimé';
  const fav = Boolean(await get('SELECT 1 FROM favorites WHERE user_id = ? AND item_id = ?', req.user!.id, item.id));
  const showStats = level >= 3;
  const views = showStats ? await all<{ user_label: string | null; at: string; action: string }>(
    'SELECT user_label, MAX(at) AS at, action FROM access_log WHERE item_id = ? GROUP BY user_label, action ORDER BY MAX(at) DESC LIMIT 8', item.id) : [];
  const viewCount = showStats ? await scalar<number>('SELECT COUNT(DISTINCT user_id) FROM access_log WHERE item_id = ?', item.id) : 0;
  const totalSize = ready.reduce((s, f) => s + Number(f.size_bytes), 0);
  const duration = Math.max(0, ...medias.map((m) => m.duration_seconds ?? 0));
  const canDownload = item.downloadable === 1 || edit;
  const maxBytes = Math.max(1, Number(setting('max_upload_mb')) || 2048) * 1024 * 1024;
  await logAccess(req, 'view', item.id);

  const docRow = (f: FileRow) => html`<li>
    <span class="cell-main">${icon(f.media === 'image' ? 'image' : 'file', 'icon file-ico')}<span><strong>${f.label || f.original_name}</strong><small class="muted">${f.label ? `${f.original_name} · ` : ''}${f.ext.toUpperCase()} · ${fmtBytes(f.size_bytes)}</small></span></span>
    <span class="actions">
      <a class="btn btn-secondary btn-sm" href="/fichiers/${f.id}/ouvrir" target="_blank" rel="noopener">${icon('external')}Ouvrir</a>
      ${canDownload ? html`<a class="btn btn-ghost btn-sm" href="/fichiers/${f.id}/telecharger" title="Télécharger" aria-label="Télécharger">${icon('download')}</a>` : ''}
      ${edit ? fileMenu(req, f) : ''}
    </span></li>`;

  const header = pageHeader(item.title, {
    lead: kindIcon(item.kind, 'lg'),
    crumbs: [['Bibliothèque', '/'], ...[...lib.crumbs(folder.id), folder].map((x) => [x.name, `/dossiers/${x.id}`] as [string, string])],
    subtitle: html`${kindBadge(item.kind)} ${item.status === 'brouillon' ? badge('Brouillon', 'amber') : ''} ${item.meeting_date ? html`${icon('calendar')} ${fmtMeetingDate(item.meeting_date, item.meeting_time)}` : ''}${item.location ? html` · ${icon('pin')} ${item.location}` : ''}`,
    actions: html`
      <form method="post" action="/elements/${item.id}/favori" class="inline" data-ajax="toggle">${csrf(req)}<button class="btn btn-secondary react-star ${fav ? 'on' : ''}" type="submit" aria-pressed="${fav ? 'true' : 'false'}">${icon('star')}<span>Favori</span></button></form>
      ${edit ? html`${btn('Modifier', `/elements/${item.id}/modifier`, { icon: 'edit' })}
        <details class="menu"><summary class="btn btn-secondary" aria-label="Plus d’actions">•••</summary><div class="menu-body action-list">
          ${btn('Versions précédentes', `/elements/${item.id}/versions`, { tone: 'ghost', icon: 'history' })}
          ${level >= 3 ? postBtn(req, `/elements/${item.id}/epingler`, item.pinned ? 'Désépingler' : 'Épingler en tête du dossier', { tone: 'ghost', icon: 'pushpin' }) : ''}
          ${postBtn(req, `/elements/${item.id}/supprimer`, 'Mettre à la corbeille', { tone: 'ghost', icon: 'trash', confirm: 'Mettre cet élément et ses fichiers à la corbeille ?' })}
        </div></details>` : ''}`,
  });

  const body = html`
    ${header}
    <div class="grid-post">
      <div class="stack">
        ${item.description ? html`<p class="lead">${item.description}</p>` : ''}
        ${medias.length ? html`<div class="stack" id="lecture">${medias.map((m) => player(req, m, chapters.filter((c) => c.file_id === m.id), edit, canDownload))}</div>` : ''}
        ${docs.length ? card(html`Documents <span class="muted small">${docs.length}</span>`, html`<ul class="list files">${docs.map(docRow)}</ul>`) : ''}
        ${edit && medias.length ? card(html`Fichiers audio et vidéo <span class="muted small">${medias.length}</span>`, html`<ul class="list files">${medias.map((f) => html`<li>
            <span class="cell-main">${icon(f.media === 'video' ? 'video' : 'mic', 'icon file-ico')}<span><strong>${f.label || f.original_name}</strong><small class="muted">${f.ext.toUpperCase()} · ${fmtBytes(f.size_bytes)}${f.duration_seconds ? ` · ${fmtDuration(f.duration_seconds)}` : ''}</small></span></span>
            <span class="actions">${canDownload ? html`<a class="btn btn-ghost btn-sm" href="/fichiers/${f.id}/telecharger" title="Télécharger" aria-label="Télécharger">${icon('download')}</a>` : ''}${fileMenu(req, f)}</span></li>`)}</ul>`) : ''}
        ${item.body ? card(bodyLabel(item.kind), html`<div class="md">${renderMarkdown(item.body)}</div>`, { actions: edit ? html`<a class="small" href="/elements/${item.id}/modifier">${icon('edit')} Modifier</a>` : '' }) : ''}
        ${!medias.length && !docs.length && !item.body ? html`<div class="card">${empty('Aucun contenu pour l’instant', edit ? 'Ajoutez le replay, l’enregistrement audio, le compte rendu ou rédigez des notes.' : 'Les fichiers n’ont pas encore été déposés.', undefined, KINDS[item.kind].icon)}</div>` : ''}
        ${edit ? card('Ajouter des fichiers', storageReady() ? html`
          <div class="uploader" id="fichiers" data-uploader data-item="${item.id}" data-max="${maxBytes}" data-csrf="${req.csrfToken}">
            <label class="dropzone" data-drop>
              <input type="file" multiple accept="${ACCEPT_ATTR}" data-files>
              ${icon('upload', 'dropzone-icon')}
              <strong>Glissez vos fichiers ici ou cliquez pour choisir</strong>
              <small class="muted">Vidéo (MP4, MOV, WEBM), audio (MP3, M4A, WAV…), PDF, Word, Excel, PowerPoint, texte, images · ${fmtBytes(maxBytes)} maximum par fichier</small>
            </label>
            <ul class="upload-list" data-list></ul>
            <noscript><p class="flash flash-error"><span>Activez JavaScript pour envoyer des fichiers.</span></p></noscript>
          </div>
          ${pending.length ? html`<div class="note"><strong>Envois inachevés</strong><p class="small muted">Resélectionnez le même fichier pour reprendre l’envoi là où il s’est arrêté, ou abandonnez-le. Ils sont effacés automatiquement après 24 h.</p>
            <ul class="list compact">${pending.map((p) => html`<li><span>${p.original_name} <small class="muted">${fmtBytes(p.size_bytes)} · ${timeAgo(p.created_at)}</small></span>${postBtn(req, `/fichiers/${p.id}/abandonner`, 'Abandonner', { tone: 'ghost', sm: true, icon: 'x' })}</li>`)}</ul></div>` : ''}`
          : html`<div class="flash flash-error"><span>Stockage des fichiers non configuré : renseignez SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY dans Vercel.</span></div>`, { id: 'depot' }) : ''}
      </div>
      <aside class="stack side">
        ${card('Informations', html`<dl class="kv small">
          <dt>Dossier</dt><dd><a href="/dossiers/${folder.id}">${folderIcon(folder)} ${lib.pathLabel(folder.id)}</a></dd>
          <dt>Type</dt><dd>${KINDS[item.kind].label}</dd>
          ${item.meeting_date ? html`<dt>Date</dt><dd>${fmtMeetingDate(item.meeting_date, item.meeting_time)}</dd>` : ''}
          ${item.location ? html`<dt>Lieu</dt><dd>${item.location}</dd>` : ''}
          ${item.participants ? html`<dt>Participants</dt><dd>${item.participants}</dd>` : ''}
          ${item.tags.length ? html`<dt>Mots-clés</dt><dd>${item.tags.map((t) => html`<a class="tag" href="/recherche?tag=${encodeURIComponent(t)}">#${t}</a>`)}</dd>` : ''}
          ${duration ? html`<dt>Durée</dt><dd>${fmtDuration(duration)}</dd>` : ''}
          ${ready.length ? html`<dt>Fichiers</dt><dd>${ready.length} · ${fmtBytes(totalSize)}</dd>` : ''}
          <dt>Téléchargement</dt><dd>${item.downloadable ? 'autorisé' : 'lecture en ligne uniquement'}</dd>
          <dt>Ajouté</dt><dd>${fmtDateTime(item.created_at)}<br><small class="muted">par ${nameOf(item.created_by)}</small></dd>
          ${item.updated_at !== item.created_at ? html`<dt>Modifié</dt><dd>${fmtDateTime(item.updated_at)}<br><small class="muted">par ${nameOf(item.updated_by)}</small></dd>` : ''}
          <dt>Votre accès</dt><dd>${LEVEL_LABELS[level]}</dd>
        </dl>`)}
        ${showStats ? card(html`Consultations <span class="muted small">${viewCount} personne(s)</span>`, views.length ? html`<ul class="list compact small">${views.map((v) => html`<li><span>${v.user_label ?? '—'}<br><small class="muted">${({ view: 'a consulté', play: 'a lu', open: 'a ouvert', download: 'a téléchargé' } as Record<string, string>)[v.action] ?? v.action} · ${timeAgo(v.at)}</small></span></li>`)}</ul>` : html`<p class="muted small">Aucune consultation.</p>`) : ''}
      </aside>
    </div>`;
  res.send(appPage(req, res, item.title, body, { activeFolder: folder.id, extraHead: html`<script src="/static/library.js" defer></script>` }));
});

function fileMenu(req: Request, f: FileRow) {
  return html`<details class="menu"><summary class="btn btn-ghost btn-sm" aria-label="Actions du fichier">•••</summary><div class="menu-body">
    <form method="post" action="/fichiers/${f.id}/renommer" class="stack">${csrf(req)}
      ${field('Libellé affiché', input('label', f.label, { maxlength: 120, placeholder: f.original_name }), { hint: 'Ex. : Replay intégral, Compte rendu signé, Diaporama…' })}
      ${field('Position', input('position', f.position, { type: 'number', min: 0, max: 999 }))}
      <button class="btn btn-secondary btn-sm" type="submit">Enregistrer</button></form>
    <hr>${postBtn(req, `/fichiers/${f.id}/supprimer`, 'Mettre à la corbeille', { tone: 'danger', sm: true, icon: 'trash', confirm: `Mettre « ${f.original_name} » à la corbeille ?` })}
  </div></details>`;
}

// ---------------------------------------------------------------------------
// Modifier, favori, épingler, corbeille
// ---------------------------------------------------------------------------
r.get('/elements/:id/modifier', async (req, res) => {
  const lib = req.lib!;
  const { item } = await loadItem(lib, idParam(req.params.id));
  assertEdit(lib, item);
  res.send(itemForm(req, res, item));
});

r.post('/elements/:id/modifier', async (req, res) => {
  const lib = req.lib!;
  const { item } = await loadItem(lib, idParam(req.params.id));
  assertEdit(lib, item);
  const f = new Form(req.body);
  const v = readItem(f);
  if (!v.folder_id || !lib.can(v.folder_id, 2)) f.error('folder_id', 'Choisissez un dossier où vous pouvez contribuer.');
  if (!f.ok) return void res.status(400).send(itemForm(req, res, { ...item, ...v }, f.errors));
  const pinned = lib.can(v.folder_id, 3) ? v.pinned : item.pinned;
  const publishing = item.status === 'brouillon' && v.status === 'publie';
  await run(
    `UPDATE items SET folder_id = ?, kind = ?, title = ?, description = ?, body = ?, meeting_date = ?, meeting_time = ?, location = ?, participants = ?,
       tags = string_to_array(?, ','), status = ?, downloadable = ?, pinned = ?, updated_by = ?, updated_at = ?, published_at = COALESCE(published_at, ?) WHERE id = ?`,
    v.folder_id, v.kind, v.title, v.description, v.body, v.meeting_date, v.meeting_time, v.location, v.participants, v.tags.join(','),
    v.status, v.downloadable, pinned, req.user!.id, sqlNow(), v.status === 'publie' ? sqlNow() : null, item.id,
  );
  await audit(req, 'item.update', 'item', item.id, {
    ...(item.folder_id !== v.folder_id ? { moved: `${item.folder_id} → ${v.folder_id}` } : {}),
    ...(item.status !== v.status ? { status: `${item.status} → ${v.status}` } : {}),
  });
  if (publishing) await notifySubscribers(req.user!, { id: item.id, ...v });
  flash(res, 'success', item.folder_id !== v.folder_id ? `Enregistré et déplacé dans « ${lib.pathLabel(v.folder_id)} ».` : 'Modifications enregistrées.');
  res.redirect(`/elements/${item.id}`);
});

r.post('/elements/:id/favori', async (req, res) => {
  const lib = req.lib!;
  const { item } = await loadItem(lib, idParam(req.params.id));
  const del = await run('DELETE FROM favorites WHERE user_id = ? AND item_id = ?', req.user!.id, item.id);
  if (!del.changes) await run('INSERT INTO favorites (user_id, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING', req.user!.id, item.id);
  if (String(req.headers.accept || '').includes('application/json')) return void res.json({ on: !del.changes });
  res.redirect(`/elements/${item.id}`);
});

r.post('/elements/:id/epingler', async (req, res) => {
  const lib = req.lib!;
  const { item, level } = await loadItem(lib, idParam(req.params.id));
  if (level < 3) throw new ForbiddenError();
  await run('UPDATE items SET pinned = 1 - pinned, updated_by = ? WHERE id = ?', req.user!.id, item.id);
  res.redirect(`/elements/${item.id}`);
});

r.post('/elements/:id/supprimer', async (req, res) => {
  const lib = req.lib!;
  const { item } = await loadItem(lib, idParam(req.params.id));
  assertEdit(lib, item);
  await trashItem(req.user!.id, item.id);
  await audit(req, 'item.trash', 'item', item.id, { title: item.title });
  flash(res, 'success', `« ${item.title} » a été mis à la corbeille.`);
  res.redirect(`/dossiers/${item.folder_id}`);
});

// ---------------------------------------------------------------------------
// Versions (historique automatique de la base)
// ---------------------------------------------------------------------------
type Version = { id: number; at: string; app_user: string | null; operation: string; old_data: Partial<Item> | null; new_data: Partial<Item> | null };

async function versions(itemId: number): Promise<Version[]> {
  return all<Version>(
    "SELECT id, to_char(at AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS') AS at, app_user, operation, old_data, new_data FROM data_history WHERE table_name = 'items' AND row_id = ? ORDER BY id DESC LIMIT 200",
    String(itemId),
  );
}

r.get('/elements/:id/versions', async (req, res) => {
  const lib = req.lib!;
  const { item } = await loadItem(lib, idParam(req.params.id));
  assertEdit(lib, item);
  const list = (await versions(item.id)).filter((v) => v.new_data);
  const show = idParam(req.query.voir);
  const selected = show ? list.find((v) => v.id === show) : undefined;
  const changed = (v: Version) => (['title', 'body', 'description', 'participants', 'folder_id', 'status', 'kind'] as const)
    .filter((k) => v.operation === 'INSERT' || JSON.stringify(v.old_data?.[k]) !== JSON.stringify(v.new_data?.[k]))
    .map((k) => ({ title: 'titre', body: 'texte', description: 'résumé', participants: 'participants', folder_id: 'dossier', status: 'statut', kind: 'type' }[k]));
  const body = html`
    ${pageHeader('Versions précédentes', { lead: kindIcon(item.kind, 'lg'), crumbs: [['Bibliothèque', '/'], [item.title, `/elements/${item.id}`]], subtitle: 'Chaque enregistrement est conservé automatiquement par la base de données.' })}
    <div class="grid-post">
      ${selected ? card(html`Version du ${fmtDateTime(selected.at)}`, html`
          <h3>${selected.new_data?.title}</h3>
          ${selected.new_data?.description ? html`<p class="muted">${selected.new_data.description}</p>` : ''}
          <div class="md version-body">${selected.new_data?.body ? renderMarkdown(selected.new_data.body) : html`<p class="muted">(texte vide)</p>`}</div>`,
        { actions: postBtn(req, `/elements/${item.id}/versions/${selected.id}/restaurer`, 'Restaurer cette version', { tone: 'primary', sm: true, icon: 'restore', confirm: 'Remplacer le titre, le résumé et le texte actuels par cette version ? (La version actuelle restera dans l’historique.)' }) })
        : html`<div class="card">${empty('Choisissez une version', 'Cliquez sur une version dans la liste pour l’afficher, puis restaurez-la si besoin.', undefined, 'history')}</div>`}
      <aside>${card(html`Historique <span class="muted small">${list.length}</span>`, html`<ul class="list compact">${list.map((v) => html`<li>
          <a href="/elements/${item.id}/versions?voir=${v.id}"><strong>${fmtDateTime(v.at)}</strong><small class="muted">${(v.app_user ?? 'Système').replace(/\s<[^>]*>\s#\d+$/, '')} · ${v.operation === 'INSERT' ? 'création' : `modifié : ${changed(v).join(', ') || 'détails'}`}</small></a>
          ${selected?.id === v.id ? badge('affichée', 'blue') : ''}</li>`)}</ul>`)}</aside>
    </div>`;
  res.send(appPage(req, res, 'Versions', body, { activeFolder: item.folder_id }));
});

r.post('/elements/:id/versions/:version/restaurer', async (req, res) => {
  const lib = req.lib!;
  const { item } = await loadItem(lib, idParam(req.params.id));
  assertEdit(lib, item);
  const v = (await versions(item.id)).find((x) => x.id === idParam(req.params.version));
  if (!v?.new_data) throw new NotFoundError('Version');
  const d = v.new_data;
  if (typeof d.title !== 'string' || !d.title) throw new BadRequestError('Version inutilisable.');
  await run('UPDATE items SET title = ?, description = ?, body = ?, participants = ?, updated_by = ?, updated_at = ? WHERE id = ?',
    d.title.slice(0, 200), d.description ?? null, (d.body ?? '').slice(0, 200000), d.participants ?? null, req.user!.id, sqlNow(), item.id);
  await audit(req, 'item.restore_version', 'item', item.id, { version: v.id });
  flash(res, 'success', `Version du ${fmtDateTime(v.at)} restaurée.`);
  res.redirect(`/elements/${item.id}`);
});

export default r;
export { MEDIA_KINDS };
