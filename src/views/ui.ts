import type { Request } from 'express';
import { html, raw, safeColor, type SafeHtml } from '../lib/html.ts';
import { initials, num } from '../lib/format.ts';

// ---------------------------------------------------------------------------
// Icônes (traits 24x24)
// ---------------------------------------------------------------------------
const ICONS: Record<string, string> = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3c2.1.7 3.5 2.8 3.5 5.7"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  heart: '<path d="M12 20s-7-4.4-9-9a5 5 0 0 1 9-3 5 5 0 0 1 9 3c-2 4.6-9 9-9 9z"/>',
  calendar: '<rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>',
  inbox: '<path d="M3 13h5l1.5 3h5L16 13h5"/><path d="M5.5 5h13L21 13v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6z"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3.2 8.2 7.5 9.5 4.3-1.3 7.5-5 7.5-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M4 20h16"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>',
  alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17v.5"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.7-1.5"/>',
  book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z"/><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20v-3"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
  send: '<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff: '<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.3 4.2M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9.5h8M8 12.5h5"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17v.5"/>',
  megaphone: '<path d="M3 10v4l11 5V5z"/><path d="M14 8.5c2 .3 4 1.6 4 3.5s-2 3.2-4 3.5M6 14.5 7.5 20"/>',
  hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11M11 10V4.5a1.5 1.5 0 0 1 3 0V11M14 10.5V6a1.5 1.5 0 0 1 3 0v7c0 4-2.5 7-6 7-2.5 0-4-1.2-5.5-3.5L3.8 13a1.5 1.5 0 0 1 2.4-1.8L8 13"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
  bookmark: '<path d="M6 3h12v18l-6-4-6 4z"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  message: '<path d="M21 12a8 8 0 0 1-11.8 7L4 20l1.1-4.6A8 8 0 1 1 21 12z"/>',
  map: '<path d="m3 6 6-2 6 2 6-2v14l-6 2-6-2-6 2z"/><path d="M9 4v14M15 6v14"/>',
  pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  pushpin: '<path d="M9 3h6l-1 6 3 3H7l3-3zM12 12v9"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  bulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  reply: '<path d="M10 8 4 13l6 5M4 13h11a5 5 0 0 1 5 5v1"/>',
  solved: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.8 2.8L16.5 9.5"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3z"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  rocket: '<path d="M12 15 9 12c1.5-4.5 4.5-8 10-9-1 5.5-4.5 8.5-9 10z"/><path d="M9 12H5l2-4h4M12 15v4l4-2v-4M6 18c-1 1-1.5 2.5-1.5 2.5S6 20 7 19"/>',
  leaf: '<path d="M5 19c0-8 5-13 15-14-1 10-6 15-14 15M5 19l7-7"/>',
  music: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  briefcase: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>',
  folderplus: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/><path d="M12 11v5M9.5 13.5h5"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/>',
  record: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  restore: '<path d="M4 12a8 8 0 1 0 2.4-5.7L4 8.5M4 4v4.5h4.5"/><path d="M12 8v4l3 2"/>',
  move: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/><path d="M9 13.5h6M13 11l2.5 2.5L13 16"/>',
  history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5M3.5 4v4.5H8"/><path d="M12 7.5V12l3 2"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M15 8l2 2"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  bellplus: '<path d="M6 16V11a6 6 0 0 1 9-5.2M18 11v5l2 2H4"/><path d="M10 20a2 2 0 0 0 4 0M19 3v5M16.5 5.5h5"/>',
  database: '<ellipse cx="12" cy="5.5" rx="8" ry="2.5"/><path d="M4 5.5v13c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5v-13M4 12c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5"/>',
};

/** Icônes proposées pour les dossiers. */
export const FOLDER_ICONS = ['folder', 'video', 'mic', 'calendar', 'users', 'book', 'briefcase', 'lock', 'star', 'archive', 'megaphone', 'bulb', 'heart', 'globe', 'music', 'leaf', 'rocket', 'sun'];

export const icon = (name: string, cls = 'icon'): SafeHtml =>
  raw(`<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ICONS.folder}</svg>`);

// ---------------------------------------------------------------------------
// Avatars et pastilles
// ---------------------------------------------------------------------------
export function avatar(name: string | null | undefined, color?: string | null, size: '' | 'sm' | 'lg' | 'xl' = ''): SafeHtml {
  const label = name || '?';
  const style = color && /^#[0-9a-fA-F]{6}$/.test(color) ? html` style="background:${color}"` : '';
  return html`<span class="avatar ${size}"${style} aria-hidden="true">${initials(label) || '?'}</span>`;
}

/** Pastille colorée d'un dossier (ou d'un groupe). */
export const folderIcon = (s: { icon: string; color: string }, size: '' | 'lg' = ''): SafeHtml =>
  html`<span class="space-ico ${size}" style="--c:${safeColor(s.color, '#4f46e5')}">${icon(s.icon)}</span>`;

/** Nom d'une personne (ou « Compte supprimé »). */
export function personName(name: string | null | undefined): SafeHtml {
  return name ? html`<span class="author">${name}</span>` : html`<span class="muted">Compte supprimé</span>`;
}

// ---------------------------------------------------------------------------
// Briques de mise en page
// ---------------------------------------------------------------------------
export function pageHeader(title: unknown, opts: { subtitle?: unknown; actions?: unknown; crumbs?: [string, string][]; lead?: unknown } = {}): SafeHtml {
  return html`<div class="page-head">
    <div class="page-head-main">
      ${opts.lead ?? ''}
      <div>
        ${opts.crumbs ? html`<nav class="crumbs">${opts.crumbs.map(([label, href]) => html`<a href="${href}">${label}</a><span>/</span>`)}</nav>` : ''}
        <h1>${title}</h1>
        ${opts.subtitle ? html`<p class="muted">${opts.subtitle}</p>` : ''}
      </div>
    </div>
    ${opts.actions ? html`<div class="actions">${opts.actions}</div>` : ''}
  </div>`;
}

export function card(title: unknown, body: unknown, opts: { actions?: unknown; flush?: boolean; cls?: string; id?: string } = {}): SafeHtml {
  return html`<section class="card ${opts.cls ?? ''}" ${opts.id ? html`id="${opts.id}"` : ''}>
    ${title ? html`<header class="card-head"><h2>${title}</h2>${opts.actions ? html`<div class="actions">${opts.actions}</div>` : ''}</header>` : ''}
    <div class="${opts.flush ? 'card-flush' : 'card-body'}">${body}</div>
  </section>`;
}

export type Tone = 'green' | 'blue' | 'amber' | 'red' | 'gray' | 'violet';
export const badge = (text: unknown, tone: Tone = 'gray'): SafeHtml => html`<span class="badge badge-${tone}">${text}</span>`;

export function stat(label: string, value: string, opts: { hint?: unknown; href?: string; tone?: Tone } = {}): SafeHtml {
  const inner = html`<span class="stat-label">${label}</span><strong class="stat-value ${opts.tone ? `tone-${opts.tone}` : ''}">${value}</strong>${opts.hint ? html`<span class="stat-hint">${opts.hint}</span>` : ''}`;
  return opts.href ? html`<a class="stat" href="${opts.href}">${inner}</a>` : html`<div class="stat">${inner}</div>`;
}

export function empty(title: string, text: unknown, action?: unknown, iconName = 'inbox'): SafeHtml {
  return html`<div class="empty">${icon(iconName, 'empty-icon')}<h3>${title}</h3><p>${text}</p>${action ?? ''}</div>`;
}

type BtnTone = 'primary' | 'secondary' | 'ghost' | 'danger';

export function btn(label: unknown, href: string, opts: { tone?: BtnTone; icon?: string; target?: string; sm?: boolean } = {}): SafeHtml {
  return html`<a class="btn btn-${opts.tone ?? 'secondary'} ${opts.sm ? 'btn-sm' : ''}" href="${href}" ${opts.target ? raw(`target="${opts.target}" rel="noopener"`) : ''}>${opts.icon ? icon(opts.icon) : ''}${label}</a>`;
}

/** Bouton qui soumet un petit formulaire POST protégé par CSRF. */
export function postBtn(
  req: Request, action: string, label: unknown,
  opts: { tone?: BtnTone; icon?: string; confirm?: string; fields?: Record<string, string | number>; sm?: boolean; title?: string; cls?: string } = {},
): SafeHtml {
  return html`<form method="post" action="${action}" class="inline ${opts.cls ?? ''}" ${opts.confirm ? html`data-confirm="${opts.confirm}"` : ''}>
    ${csrf(req)}
    ${Object.entries(opts.fields ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
    <button class="btn btn-${opts.tone ?? 'secondary'} ${opts.sm ? 'btn-sm' : ''}" type="submit" ${opts.title ? html`title="${opts.title}" aria-label="${opts.title}"` : ''}>${opts.icon ? icon(opts.icon) : ''}${label}</button>
  </form>`;
}

export const csrf = (req: Request): SafeHtml => html`<input type="hidden" name="_csrf" value="${req.csrfToken}">`;

/** Erreurs d'un formulaire, en tête. */
export const formErrors = (errors: Record<string, string>): SafeHtml =>
  Object.keys(errors).length ? html`<div class="flash flash-error" role="alert">${icon('alert')}<span>Vérifiez le formulaire : ${Object.values(errors)[0]}</span></div>` : html``;

// ---------------------------------------------------------------------------
// Champs de formulaire
// ---------------------------------------------------------------------------
type FieldOpts = { hint?: unknown; error?: string; required?: boolean; cls?: string };

export function field(label: string, control: unknown, opts: FieldOpts = {}): SafeHtml {
  return html`<label class="field ${opts.cls ?? ''} ${opts.error ? 'has-error' : ''}">
    <span class="field-label">${label}${opts.required ? html`<em aria-hidden="true">*</em>` : ''}</span>
    ${control}
    ${opts.error ? html`<span class="field-error">${opts.error}</span>` : opts.hint ? html`<span class="field-hint">${opts.hint}</span>` : ''}
  </label>`;
}

type InputAttrs = { type?: string; placeholder?: string; required?: boolean; min?: string | number; max?: string | number; step?: string; autocomplete?: string; maxlength?: number; pattern?: string; inputmode?: string; readonly?: boolean; autofocus?: boolean; id?: string };

export function input(name: string, value: unknown, a: InputAttrs = {}): SafeHtml {
  return html`<input name="${name}" id="${a.id ?? `f-${name}`}" type="${a.type ?? 'text'}" value="${value ?? ''}"
    ${a.placeholder ? html`placeholder="${a.placeholder}"` : ''} ${a.required ? raw('required') : ''}
    ${a.min !== undefined ? html`min="${a.min}"` : ''} ${a.max !== undefined ? html`max="${a.max}"` : ''}
    ${a.step ? html`step="${a.step}"` : ''} ${a.autocomplete ? html`autocomplete="${a.autocomplete}"` : ''}
    ${html`maxlength="${a.maxlength ?? 200}"`} ${a.pattern ? html`pattern="${a.pattern}"` : ''}
    ${a.inputmode ? html`inputmode="${a.inputmode}"` : ''} ${a.readonly ? raw('readonly') : ''} ${a.autofocus ? raw('autofocus') : ''}>`;
}

export const textarea = (name: string, value: unknown, rows = 4, maxlength = 5000, opts: { placeholder?: string; required?: boolean; autofocus?: boolean; id?: string } = {}): SafeHtml =>
  html`<textarea name="${name}" id="${opts.id ?? `f-${name}`}" rows="${rows}" maxlength="${maxlength}" ${opts.placeholder ? html`placeholder="${opts.placeholder}"` : ''} ${opts.required ? raw('required') : ''} ${opts.autofocus ? raw('autofocus') : ''}>${value ?? ''}</textarea>`;

export function select(name: string, options: [string | number, string][], selected: unknown, opts: { empty?: string; required?: boolean; autosubmit?: boolean } = {}): SafeHtml {
  const sel = String(selected ?? '');
  return html`<select name="${name}" id="f-${name}" ${opts.required ? raw('required') : ''} ${opts.autosubmit ? raw('data-autosubmit') : ''}>
    ${opts.empty !== undefined ? html`<option value="">${opts.empty}</option>` : ''}
    ${options.map(([v, l]) => html`<option value="${v}" ${sel === String(v) ? raw('selected') : ''}>${l}</option>`)}
  </select>`;
}

export const checkbox = (name: string, checked: unknown, label: unknown, hint?: unknown): SafeHtml =>
  html`<label class="check"><input type="checkbox" name="${name}" value="1" ${checked ? raw('checked') : ''}><span><span>${label}</span>${hint ? html`<small>${hint}</small>` : ''}</span></label>`;

export const radio = (name: string, value: string, checked: boolean, label: unknown, hint?: unknown): SafeHtml =>
  html`<label class="check"><input type="radio" name="${name}" value="${value}" ${checked ? raw('checked') : ''}><span><span>${label}</span>${hint ? html`<small>${hint}</small>` : ''}</span></label>`;

/** Zone de rédaction Markdown avec aide à la mise en forme. */
export function editor(name: string, value: unknown, opts: { rows?: number; max?: number; placeholder?: string; required?: boolean; autofocus?: boolean } = {}): SafeHtml {
  return html`<div class="editor">
    <div class="editor-bar" aria-hidden="true">
      <button type="button" data-md="**" title="Gras"><b>G</b></button>
      <button type="button" data-md="*" title="Italique"><i>I</i></button>
      <button type="button" data-md="link" title="Lien">${icon('link')}</button>
      <button type="button" data-md="list" title="Liste">•</button>
      <button type="button" data-md="quote" title="Citation">❝</button>
      <button type="button" data-md="code" title="Code">${raw('&lt;/&gt;')}</button>
    </div>
    ${textarea(name, value, opts.rows ?? 6, opts.max ?? 20000, { placeholder: opts.placeholder, required: opts.required, autofocus: opts.autofocus })}
    <span class="editor-hint">Mise en forme : **gras**, *italique*, [lien](https://…), - liste, &gt; citation</span>
  </div>`;
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------
export function pagination(req: Request, page: number, total: number, perPage: number): SafeHtml {
  const pages = Math.max(1, Math.ceil(total / perPage));
  if (pages <= 1) return html``;
  const link = (p: number) => {
    const u = new URLSearchParams(Object.entries(req.query).filter(([, v]) => typeof v === 'string') as [string, string][]);
    u.set('page', String(p));
    return `?${u.toString()}`;
  };
  return html`<div class="pager">
    <span class="muted">${num(total)} résultats · page ${page} / ${pages}</span>
    <span class="pager-links">
      ${page > 1 ? html`<a class="btn btn-secondary btn-sm" href="${link(page - 1)}">Précédent</a>` : ''}
      ${page < pages ? html`<a class="btn btn-secondary btn-sm" href="${link(page + 1)}">Suivant</a>` : ''}
    </span>
  </div>`;
}

export const pageParam = (req: Request): number => Math.max(1, Math.min(10_000, Number(req.query.page) || 1));

// ---------------------------------------------------------------------------
// Libellés
// ---------------------------------------------------------------------------
export const USER_STATUS: Record<string, [string, Tone]> = {
  pending: ['Invitation envoyée', 'amber'],
  active: ['Actif', 'green'],
  suspended: ['Suspendu', 'red'],
};

export const COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#f97316', '#ec4899', '#64748b'];

/** Choix de couleur par pastilles. */
export const swatches = (name: string, value: string | null | undefined): SafeHtml =>
  html`<div class="swatches">${COLORS.map((c) => html`<label class="swatch"><input type="radio" name="${name}" value="${c}" ${(value ?? COLORS[0]) === c ? raw('checked') : ''}><span style="background:${safeColor(c)}"></span></label>`)}</div>`;
