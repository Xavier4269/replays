import type { Request, Response } from 'express';
import { can, portalUrl, readFlash, ROLE_LABELS, type Perm } from '../lib/auth.ts';
import { html, raw, safeColor, type SafeHtml } from '../lib/html.ts';
import { initials } from '../lib/format.ts';
import { settings } from '../db/index.ts';
import { folderTree } from './library.ts';
import { avatar, csrf, icon } from './ui.ts';
import { profileMenu, spaceBanner, type Space, type SpaceKey } from './spaces.ts';
import { botidScriptTag } from '../lib/botid.ts';

type NavItem = { label: string; href: string; icon: string; perm?: Perm; count?: number; show?: boolean };

function head(title: string, org: Record<string, string>, extra?: SafeHtml): SafeHtml {
  return html`<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${title} · ${org.org_name}</title>
  <link rel="stylesheet" href="/static/app.css?v=2">
  <link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
  ${extra ?? ''}
  <script src="/static/app.js?v=2" defer></script>
  ${raw(botidScriptTag())}
</head>`;
}

function flashBox(req: Request, res: Response): SafeHtml {
  const f = readFlash(req, res);
  if (!f) return html``;
  return html`<div class="flash flash-${f.type}" role="status">${icon(f.type === 'error' ? 'alert' : 'check')}<span>${f.text}</span><button type="button" class="flash-close" data-dismiss aria-label="Fermer">${icon('x')}</button></div>`;
}

function currentPath(req: Request): string {
  return req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';
}

function isActive(req: Request, href: string): boolean {
  const p = currentPath(req);
  if (href === '/' || href === '/admin') return p === href;
  return p === href || p.startsWith(`${href}/`);
}

const navItem = (req: Request, i: NavItem): SafeHtml =>
  html`<a href="${i.href}" class="nav-item ${isActive(req, i.href) ? 'active' : ''}">${icon(i.icon)}<span>${i.label}</span>${i.count ? html`<b class="nav-count">${i.count > 99 ? '99+' : i.count}</b>` : ''}</a>`;

/** Page de l'application (utilisateur connecté) : barre latérale avec l'arborescence des dossiers. */
export function appPage(req: Request, res: Response, title: string, body: unknown, opts: { activeFolder?: number; extraHead?: SafeHtml; wide?: boolean; bodyCls?: string } = {}): string {
  const org = settings();
  const user = req.user!;
  const lib = req.lib;
  const portal = portalUrl();
  const canContribute = !!lib && lib.idsWith(2).length > 0;
  const canManageSome = !!lib && lib.idsWith(3).length > 0;

  const main: NavItem[] = [
    { label: 'Accueil', href: '/', icon: 'home' },
    { label: 'Favoris', href: '/favoris', icon: 'star' },
    { label: 'Consultés récemment', href: '/recents', icon: 'clock' },
    { label: 'Corbeille', href: '/corbeille', icon: 'trash', show: canManageSome || canContribute },
  ];
  const admin = ([
    { label: 'Vue d’ensemble', href: '/admin', icon: 'chart', perm: 'users:manage' },
    { label: 'Utilisateurs', href: '/admin/utilisateurs', icon: 'users', perm: 'users:manage' },
    { label: 'Groupes', href: '/admin/groupes', icon: 'layers', perm: 'groups:manage' },
    { label: 'Consultations', href: '/admin/consultations', icon: 'eye', perm: 'consultations' },
    { label: 'Paramètres', href: '/admin/parametres', icon: 'sliders', perm: 'settings' },
    { label: 'Journal d’audit', href: '/admin/audit', icon: 'lock', perm: 'audit' },
    { label: 'Journal des e-mails', href: '/admin/emails', icon: 'inbox', perm: 'audit' },
  ] as NavItem[]).filter((i) => can(user, i.perm as Perm));

  // Sélecteur d'espace : « Bibliothèque » est la vue d'un membre (sans le groupe Administration) ;
  // l'administration s'ouvre depuis le menu du profil et rappelle les éléments en attente.
  const p = currentPath(req);
  const space: SpaceKey = admin.length && (p === '/admin' || p.startsWith('/admin/')) ? 'admin' : 'perso';
  const spaces: Space[] = [{ key: 'perso', label: 'Bibliothèque', hint: 'Dossiers, replays, comptes rendus', href: '/', icon: 'home' }];
  if (admin.length) {
    spaces.push({ key: 'admin', label: 'Administration', hint: 'Utilisateurs, groupes, paramètres', href: admin[0].href, icon: 'shield', count: admin.reduce((n, i) => n + (i.count ?? 0), 0) });
  }

  return '<!doctype html>' + html`<html lang="fr" style="--accent:${safeColor(org.org_color, '#4f46e5')}">
${head(title, org, opts.extraHead)}
<body class="app ${opts.bodyCls ?? ''}">
  <aside class="sidebar" id="sidebar">
    <a class="brand" href="/">
      <span class="brand-logo">${initials(org.org_name) || 'B'}</span>
      <span class="brand-text"><strong>${org.org_name}</strong><small>${org.org_tagline || 'Bibliothèque'}</small></span>
    </a>
    <nav class="nav">
      <div class="nav-group">${main.filter((i) => i.show !== false).map((i) => navItem(req, i))}</div>
      <div class="nav-group"><span class="nav-title">Bibliothèque${lib?.librarian ? html` <a class="nav-title-action" href="/dossiers/nouveau" title="Nouveau dossier racine" aria-label="Nouveau dossier">${icon('plus')}</a>` : ''}</span>
        ${lib ? folderTree(lib, opts.activeFolder) : ''}
      </div>
      ${space === 'admin' ? html`<div class="nav-group"><span class="nav-title">Administration</span>${admin.map((i) => navItem(req, i))}</div>` : ''}
    </nav>
    <div class="sidebar-foot">
      ${spaces.length > 1 ? profileMenu(req, {
        name: user.name, role: ROLE_LABELS[user.role], avatar: avatar(user.name, user.avatar_color), spaces, current: space, placement: 'up',
        links: [{ label: 'Mon profil', href: '/compte/profil', icon: 'user' }, { label: 'Sécurité', href: '/compte/securite', icon: 'lock' }],
      }) : html`      <a class="me" href="/compte/profil">
        ${avatar(user.name, user.avatar_color)}
        <span class="me-text"><strong>${user.name}</strong><small>${ROLE_LABELS[user.role]}</small></span>
      </a>`}
      <form method="post" action="/deconnexion">${csrf(req)}<button class="icon-btn" title="Se déconnecter" aria-label="Se déconnecter">${icon('logout')}</button></form>
    </div>
  </aside>
  <div class="sidebar-backdrop" data-toggle-sidebar></div>
  <div class="main">
    ${spaceBanner(req, spaces, space, 'perso')}
    <header class="topbar">
      <button class="icon-btn mobile-only" type="button" data-toggle-sidebar aria-label="Menu">${icon('menu')}</button>
      <form class="search" action="/recherche" method="get" role="search">${icon('search')}<input name="q" type="search" placeholder="Rechercher une réunion, un compte rendu, une note…" maxlength="100" aria-label="Rechercher" value="${currentPath(req) === '/recherche' && typeof req.query.q === 'string' ? req.query.q : ''}"></form>
      <div class="topbar-actions">
        ${canContribute ? html`<a class="btn btn-primary btn-sm" href="/elements/nouveau${opts.activeFolder && lib?.can(opts.activeFolder, 2) ? `?dossier=${opts.activeFolder}` : ''}">${icon('plus')}<span>Ajouter</span></a>` : ''}
        ${portal ? html`<a class="btn btn-secondary btn-sm btn-portal" href="${portal}" title="Retour au portail">${icon('arrow')}<span>Portail</span></a>` : ''}
      </div>
    </header>
    <main class="content ${opts.wide ? 'wide' : ''}">
      ${flashBox(req, res)}
      ${body}
    </main>
  </div>
</body>
</html>`.value;
}

/** Pages publiques (confidentialité). */
export function publicPage(req: Request, res: Response, title: string, body: unknown): string {
  const org = settings();
  const portal = portalUrl();
  return '<!doctype html>' + html`<html lang="fr" style="--accent:${safeColor(org.org_color, '#4f46e5')}">
${head(title, org)}
<body class="public">
  <header class="public-head">
    <a class="brand" href="/"><span class="brand-logo">${initials(org.org_name) || 'B'}</span><span class="brand-text"><strong>${org.org_name}</strong><small>${org.org_tagline}</small></span></a>
    <nav class="public-nav">
      ${req.user ? html`<a class="btn btn-primary btn-sm" href="/">Accéder à la bibliothèque</a>` : html`<a class="btn btn-secondary btn-sm" href="/connexion">${icon('user')}Se connecter</a>`}
      ${portal ? html`<a class="btn btn-secondary btn-sm" href="${portal}">${icon('arrow')}Portail</a>` : ''}
    </nav>
  </header>
  <main class="public-main">
    ${flashBox(req, res)}
    ${body}
  </main>
  <footer class="public-foot">
    <span>${org.org_name}</span>
    <a href="/confidentialite">Protection des données</a>
  </footer>
</body>
</html>`.value;
}

/** Pages d'authentification (carte centrée). */
export function authPage(req: Request, res: Response, title: string, body: unknown): string {
  const org = settings();
  return '<!doctype html>' + html`<html lang="fr" style="--accent:${safeColor(org.org_color, '#4f46e5')}">
${head(title, org)}
<body class="auth">
  <main class="auth-box">
    <div class="auth-brand"><span class="brand-logo lg">${initials(org.org_name) || 'B'}</span><span class="brand-text"><strong>${org.org_name}</strong><small>${org.org_tagline}</small></span></div>
    ${flashBox(req, res)}
    ${body}
  </main>
  <p class="auth-foot">${icon('lock')} Connexion chiffrée · <a href="/confidentialite">Protection des données</a></p>
</body>
</html>`.value;
}
