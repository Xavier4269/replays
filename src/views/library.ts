import type { Access, FolderNode } from '../services/access.ts';
import { KINDS, type ItemListRow, type Kind } from '../services/library.ts';
import { fmtBytes, fmtDuration, fmtShortDate, num, timeAgo } from '../lib/format.ts';
import { html, safeColor, type SafeHtml } from '../lib/html.ts';
import { badge, folderIcon, icon, type Tone } from './ui.ts';

/** Pastille de type d'élément. */
export const kindBadge = (kind: Kind): SafeHtml => {
  const k = KINDS[kind];
  return html`<span class="badge badge-${k.tone as Tone}">${icon(k.icon)}${k.label}</span>`;
};

export const kindIcon = (kind: Kind, size: '' | 'lg' = ''): SafeHtml =>
  html`<span class="kind-ico kind-${kind} ${size}">${icon(KINDS[kind].icon)}</span>`;

const MEDIA_ICONS: Record<string, [string, string]> = { video: ['video', 'Vidéo'], audio: ['mic', 'Audio'], document: ['file', 'Document'], image: ['image', 'Image'] };

/** Résumé du contenu : icônes des médias, durée, taille, notes. */
export function contentSummary(r: Pick<ItemListRow, 'medias' | 'duration' | 'file_count' | 'total_size' | 'body_length'>): SafeHtml {
  const medias = (r.medias ?? '').split(',').filter(Boolean);
  return html`<span class="content-summary">
    ${medias.map((m) => html`<span title="${MEDIA_ICONS[m]?.[1] ?? m}">${icon(MEDIA_ICONS[m]?.[0] ?? 'file')}</span>`)}
    ${r.body_length ? html`<span title="Notes rédigées">${icon('edit')}</span>` : ''}
    ${r.duration ? html`<span class="muted">${fmtDuration(r.duration)}</span>` : ''}
    ${r.file_count ? html`<span class="muted">${r.file_count} fichier${r.file_count > 1 ? 's' : ''} · ${fmtBytes(r.total_size)}</span>` : ''}
  </span>`;
}

/** Tableau d'éléments (dossier, recherche, favoris…). */
export function itemTable(lib: Access, rows: ItemListRow[], opts: { showFolder?: boolean } = {}): SafeHtml {
  return html`<table class="table table-hover items-table"><thead><tr><th>Élément</th>${opts.showFolder ? html`<th>Dossier</th>` : ''}<th>Date</th><th>Contenu</th><th class="right">Mis à jour</th></tr></thead><tbody>
    ${rows.map((r) => html`<tr data-href="/elements/${r.id}">
      <td><a class="cell-main" href="/elements/${r.id}">${kindIcon(r.kind)}<span><strong>${r.pinned ? html`${icon('pushpin')} ` : ''}${r.title}</strong>
        <small class="muted">${KINDS[r.kind].label}${r.status === 'brouillon' ? html` · ${badge('brouillon', 'amber')}` : ''}${r.tags?.length ? html` · ${r.tags.slice(0, 4).map((t) => html`<span class="tag sm">${t}</span>`)}` : ''}</small></span></a></td>
      ${opts.showFolder ? html`<td class="small"><a href="/dossiers/${r.folder_id}">${lib.pathLabel(r.folder_id)}</a></td>` : ''}
      <td class="nowrap small">${r.meeting_date ? fmtShortDate(r.meeting_date) : html`<span class="muted">—</span>`}</td>
      <td>${contentSummary(r)}</td>
      <td class="right small muted nowrap">${timeAgo(r.updated_at)}</td>
    </tr>`)}
  </tbody></table>`;
}

/** Carte de dossier (grille). */
export function folderCard(f: FolderNode, stats: { items?: number; subfolders?: number } = {}, lib?: Access): SafeHtml {
  const restricted = f.access_mode === 'restricted';
  return html`<a class="folder-card" href="/dossiers/${f.id}" style="--c:${safeColor(f.color)}">
    <span class="folder-card-head">${folderIcon(f)}${restricted ? html`<span class="folder-lock" title="Accès restreint">${icon('lock')}</span>` : ''}</span>
    <strong>${f.name}</strong>
    ${f.description ? html`<small class="muted clamp-2">${f.description}</small>` : ''}
    <small class="muted folder-card-foot">${stats.subfolders ? `${num(stats.subfolders)} dossier${stats.subfolders > 1 ? 's' : ''} · ` : ''}${num(stats.items ?? 0)} élément${(stats.items ?? 0) > 1 ? 's' : ''}${lib && lib.level(f.id) >= 2 ? html` · <span class="lvl">${lib.level(f.id) === 3 ? 'gestion' : 'contribution'}</span>` : ''}</small>
  </a>`;
}

/** Arborescence de la barre latérale : dossiers visibles, branche active dépliée. */
export function folderTree(lib: Access, activeId?: number): SafeHtml {
  const open = new Set<number>(activeId ? [...lib.ancestors(activeId).map((f) => f.id), activeId] : []);
  let budget = 400; // garde-fou d'affichage pour les très grosses arborescences
  const node = (f: FolderNode, depth: number): SafeHtml => {
    if (budget-- <= 0) return html``;
    const kids = depth < 12 ? lib.visibleChildren(f.id) : [];
    const link = html`<a href="/dossiers/${f.id}" class="tree-link ${activeId === f.id ? 'active' : ''}" title="${f.name}">
      <span class="space-dot" style="--c:${safeColor(f.color)}">${icon(f.icon)}</span><span class="tree-name">${f.name}</span>${f.access_mode === 'restricted' ? html`<span class="tree-lock">${icon('lock')}</span>` : ''}</a>`;
    if (!kids.length) return html`<li class="tree-leaf">${link}</li>`;
    return html`<li><details ${open.has(f.id) ? html`open` : ''}><summary>${link}</summary><ul>${kids.map((k) => node(k, depth + 1))}</ul></details></li>`;
  };
  const roots = lib.roots();
  if (!roots.length) return html`<p class="tree-empty muted small">Aucun dossier ne vous est encore ouvert.</p>`;
  return html`<ul class="tree">${roots.map((f) => node(f, 0))}</ul>`;
}
