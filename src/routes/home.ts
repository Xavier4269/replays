import { Router } from 'express';
import { all, scalar, setting } from '../db/index.ts';
import { fmtShortDate, num, timeAgo } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { qs } from '../lib/validate.ts';
import { idList } from '../services/access.ts';
import { ITEM_LIST_COLUMNS, KIND_KEYS, KINDS, visibleItems, type ItemListRow } from '../services/library.ts';
import { appPage } from '../views/layout.ts';
import { folderCard, itemTable, kindIcon } from '../views/library.ts';
import { btn, card, empty, folderIcon, icon, pageHeader, pageParam, pagination, select, stat } from '../views/ui.ts';

const r = Router();

/** Nombre d'éléments publiés par dossier (pour les cartes). */
async function itemCounts(folderIds: number[]): Promise<Map<number, number>> {
  if (!folderIds.length) return new Map();
  const rows = await all<{ folder_id: number; n: number }>(
    "SELECT folder_id, COUNT(*) AS n FROM items WHERE deleted_at IS NULL AND status = 'publie' AND folder_id = ANY(string_to_array(?, ',')::bigint[]) GROUP BY folder_id",
    idList(folderIds),
  );
  return new Map(rows.map((x) => [x.folder_id, x.n]));
}
export { itemCounts };

// ---------------------------------------------------------------------------
// Accueil
// ---------------------------------------------------------------------------
r.get('/', async (req, res) => {
  const lib = req.lib!;
  const v = visibleItems(lib);
  const roots = lib.roots();
  const counts = await itemCounts(roots.map((f) => f.id));
  const latest = await all<ItemListRow>(
    `SELECT ${ITEM_LIST_COLUMNS} FROM items i WHERE ${v.where} AND i.status = 'publie' ORDER BY COALESCE(i.published_at, i.created_at) DESC, i.id DESC LIMIT 10`, ...v.params);
  const recent = await all<{ id: number; title: string; kind: ItemListRow['kind']; last: string }>(
    `SELECT i.id, i.title, i.kind, MAX(a.at) AS last FROM access_log a JOIN items i ON i.id = a.item_id
     WHERE a.user_id = ? AND ${v.where} GROUP BY i.id, i.title, i.kind ORDER BY last DESC LIMIT 6`, req.user!.id, ...v.params);
  const favs = await all<{ id: number; title: string; kind: ItemListRow['kind']; meeting_date: string | null }>(
    `SELECT i.id, i.title, i.kind, i.meeting_date FROM favorites fv JOIN items i ON i.id = fv.item_id WHERE fv.user_id = ? AND ${v.where} ORDER BY fv.created_at DESC LIMIT 6`,
    req.user!.id, ...v.params);
  const totals = await all<{ kind: string; n: number }>(`SELECT i.kind, COUNT(*) AS n FROM items i WHERE ${v.where} GROUP BY i.kind`, ...v.params);
  const total = totals.reduce((s, t) => s + t.n, 0);
  const byKind = (k: string) => totals.find((t) => t.kind === k)?.n ?? 0;

  const mini = (list: { id: number; title: string; kind: ItemListRow['kind'] }[], meta: (x: any) => string) => html`<ul class="people">${list.map((x) => html`<li><a href="/elements/${x.id}">${kindIcon(x.kind)}<span><strong>${x.title}</strong><small class="muted">${meta(x)}</small></span></a></li>`)}</ul>`;

  const body = html`
    <section class="card welcome"><div class="card-body">
      <h2>${setting('welcome_title')}</h2>
      <p class="muted">${setting('welcome_message')}</p>
      ${lib.idsWith(2).length ? html`<div class="actions-row">${btn('Ajouter une réunion ou un document', '/elements/nouveau', { tone: 'primary', icon: 'plus' })}${btn('Rechercher', '/recherche', { icon: 'search' })}</div>` : ''}
    </div></section>
    <div class="stats">
      ${stat('Dossiers accessibles', num(lib.idsWith(1).length))}
      ${stat('Éléments', num(total))}
      ${stat('Réunions', num(byKind('reunion')), { hint: `${num(byKind('video') + byKind('audio') + byKind('enregistrement'))} vidéos, audios et enregistrements` })}
      ${stat('Comptes rendus et notes', num(byKind('compte_rendu') + byKind('note')))}
    </div>
    <div class="grid-feed">
      <div class="stack">
        <div class="row-between"><h2 class="section-title">Vos dossiers</h2>${lib.librarian ? btn('Nouveau dossier', '/dossiers/nouveau', { sm: true, icon: 'folderplus' }) : ''}</div>
        ${roots.length ? html`<div class="folder-grid">${roots.map((f) => folderCard(f, { items: counts.get(f.id), subfolders: lib.visibleChildren(f.id).length }, lib))}</div>`
          : html`<div class="card">${empty('Aucun dossier pour l’instant', lib.librarian ? 'Créez le premier dossier de la bibliothèque.' : 'Aucun dossier ne vous est encore ouvert. Un administrateur peut vous donner accès.', lib.librarian ? btn('Créer un dossier', '/dossiers/nouveau', { tone: 'primary', icon: 'folderplus' }) : '', 'folder')}</div>`}
        ${card('Derniers ajouts', latest.length ? itemTable(lib, latest, { showFolder: true }) : empty('Rien de nouveau', 'Les réunions, enregistrements et documents ajoutés apparaîtront ici.', undefined, 'inbox'), { flush: true })}
      </div>
      <aside class="stack side">
        ${card('Consultés récemment', recent.length ? mini(recent, (x) => timeAgo(x.last)) : html`<p class="muted small">Vos dernières consultations apparaîtront ici.</p>`, { actions: recent.length ? html`<a class="small" href="/recents">Tout voir</a>` : '' })}
        ${card('Favoris', favs.length ? mini(favs, (x) => (x.meeting_date ? fmtShortDate(x.meeting_date) : KINDS[x.kind as ItemListRow['kind']].label)) : html`<p class="muted small">Ajoutez des éléments à vos favoris avec l’étoile ${icon('star')}.</p>`, { actions: favs.length ? html`<a class="small" href="/favoris">Tout voir</a>` : '' })}
      </aside>
    </div>`;
  res.send(appPage(req, res, 'Accueil', body));
});

// ---------------------------------------------------------------------------
// Favoris et consultations récentes
// ---------------------------------------------------------------------------
r.get('/favoris', async (req, res) => {
  const lib = req.lib!;
  const v = visibleItems(lib);
  const rows = await all<ItemListRow>(
    `SELECT ${ITEM_LIST_COLUMNS} FROM favorites fv JOIN items i ON i.id = fv.item_id WHERE fv.user_id = ? AND ${v.where} ORDER BY fv.created_at DESC LIMIT 200`,
    req.user!.id, ...v.params);
  res.send(appPage(req, res, 'Favoris', html`
    ${pageHeader('Favoris', { subtitle: 'Les éléments que vous avez marqués d’une étoile.' })}
    ${card('', rows.length ? itemTable(lib, rows, { showFolder: true }) : empty('Aucun favori', 'Ouvrez un élément puis cliquez sur « Ajouter aux favoris ».', undefined, 'star'), { flush: true })}`));
});

r.get('/recents', async (req, res) => {
  const lib = req.lib!;
  const v = visibleItems(lib);
  const rows = await all<ItemListRow & { last: string }>(
    `SELECT ${ITEM_LIST_COLUMNS}, x.last FROM (SELECT item_id, MAX(at) AS last FROM access_log WHERE user_id = ? GROUP BY item_id) x
     JOIN items i ON i.id = x.item_id WHERE ${v.where} ORDER BY x.last DESC LIMIT 50`,
    req.user!.id, ...v.params);
  res.send(appPage(req, res, 'Consultés récemment', html`
    ${pageHeader('Consultés récemment', { subtitle: 'Vos 50 dernières consultations.' })}
    ${card('', rows.length ? itemTable(lib, rows, { showFolder: true }) : empty('Aucune consultation', 'Les éléments que vous ouvrez apparaîtront ici.', undefined, 'clock'), { flush: true })}`));
});

// ---------------------------------------------------------------------------
// Recherche (plein texte en français + titres, mots-clés, noms de fichiers, dossiers)
// ---------------------------------------------------------------------------
r.get('/recherche', async (req, res) => {
  const lib = req.lib!;
  const q = qs(req.query.q).slice(0, 100);
  const kind = KIND_KEYS.includes(String(req.query.type) as ItemListRow['kind']) ? String(req.query.type) : '';
  const tag = qs(req.query.tag).toLowerCase().slice(0, 40);
  const page = pageParam(req);
  const v = visibleItems(lib);
  const conds = [v.where];
  const params: (string | number)[] = [...v.params];
  let rank = '0';
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    conds.push(`(i.search @@ websearch_to_tsquery('french', ?) OR i.title ILIKE ? ESCAPE '\\' OR ? = ANY(i.tags)
      OR EXISTS (SELECT 1 FROM files f WHERE f.item_id = i.id AND f.deleted_at IS NULL AND (f.original_name ILIKE ? ESCAPE '\\' OR f.label ILIKE ? ESCAPE '\\')))`);
    params.push(q, like, q.toLowerCase(), like, like);
    rank = `ts_rank(i.search, websearch_to_tsquery('french', ?))`;
  }
  if (kind) conds.push('i.kind = ?'), params.push(kind);
  if (tag) conds.push('? = ANY(i.tags)'), params.push(tag);
  const where = conds.join(' AND ');
  const searching = Boolean(q || kind || tag);
  const total = searching ? await scalar<number>(`SELECT COUNT(*) FROM items i WHERE ${where}`, ...params) : 0;
  const rows = searching
    ? await all<ItemListRow>(
      `SELECT ${ITEM_LIST_COLUMNS} FROM items i WHERE ${where}
       ORDER BY ${rank} DESC, i.meeting_date DESC NULLS LAST, i.id DESC LIMIT 30 OFFSET ?`,
      ...params, ...(q ? [q] : []), (page - 1) * 30)
    : [];
  const folderHits = q ? [...lib.alive].map((id) => lib.byId.get(id)!).filter((f) => lib.can(f.id, 1) && f.name.toLowerCase().includes(q.toLowerCase())).slice(0, 12) : [];
  const tags = await all<{ tag: string; n: number }>(`SELECT t AS tag, COUNT(*) AS n FROM items i, unnest(i.tags) t WHERE ${v.where} GROUP BY t ORDER BY n DESC, t LIMIT 30`, ...v.params);

  const body = html`
    ${pageHeader('Recherche', { subtitle: searching ? `${num(total)} élément(s) trouvé(s)` : 'Cherchez dans les titres, descriptions, participants, notes, comptes rendus, mots-clés et noms de fichiers.' })}
    <form class="filters" method="get" action="/recherche">
      <input type="search" name="q" value="${q}" placeholder="Ex. : assemblée générale budget" maxlength="100" aria-label="Rechercher" autofocus>
      ${select('type', KIND_KEYS.map((k) => [k, KINDS[k].label] as [string, string]), kind, { empty: 'Tous les types', autosubmit: true })}
      ${tag ? html`<input type="hidden" name="tag" value="${tag}"><a class="tag" href="/recherche?q=${encodeURIComponent(q)}&type=${kind}">#${tag} ${icon('x')}</a>` : ''}
      <button class="btn btn-secondary" type="submit">${icon('search')}Rechercher</button>
    </form>
    ${folderHits.length ? html`<div class="chips">${folderHits.map((f) => html`<a class="folder-chip" href="/dossiers/${f.id}">${folderIcon(f)}<span>${lib.pathLabel(f.id)}</span></a>`)}</div>` : ''}
    ${searching ? card('', rows.length ? html`${itemTable(lib, rows, { showFolder: true })}${pagination(req, page, total, 30)}` : empty('Aucun résultat', 'Essayez d’autres mots, ou retirez un filtre.', undefined, 'search'), { flush: true }) : ''}
    ${tags.length ? card('Mots-clés', html`<div class="chips">${tags.map((t) => html`<a class="tag" href="/recherche?tag=${encodeURIComponent(t.tag)}">#${t.tag} <small class="muted">${t.n}</small></a>`)}</div>`) : ''}`;
  res.send(appPage(req, res, 'Recherche', body));
});

export default r;
