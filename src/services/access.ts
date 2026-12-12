import { all } from '../db/index.ts';
import type { Role, User } from '../lib/auth.ts';

/**
 * Droits d'accès aux dossiers.
 *
 * Niveaux : 0 aucun · 1 lecture · 2 contribution · 3 gestion.
 * Pour un dossier F et une personne P :
 *   - administrateur et bibliothécaire : gestion partout ;
 *   - sinon niveau(P, F) = max(
 *       accès accordés sur F à P ou à l'un de ses groupes,
 *       1 si F est ouvert à « tous les membres »,
 *       niveau(P, parent de F) si F n'est pas « restreint »).
 * Un dossier dans la corbeille (ou dont un ancêtre y est) n'est plus accessible.
 * Toute la logique est ici, en un seul endroit, et couverte par des tests.
 */
export type Level = 0 | 1 | 2 | 3;
export type AccessMode = 'inherit' | 'members' | 'restricted';
export type LevelName = 'lecture' | 'contribution' | 'gestion';

export const LEVEL_OF: Record<LevelName, Level> = { lecture: 1, contribution: 2, gestion: 3 };
export const LEVEL_LABELS: Record<number, string> = { 0: 'Aucun accès', 1: 'Lecture', 2: 'Contribution', 3: 'Gestion' };
export const LEVEL_HINTS: Record<LevelName, string> = {
  lecture: 'Voir le dossier, lire les replays, ouvrir les documents.',
  contribution: 'Lecture + ajouter des éléments et des fichiers, modifier les siens.',
  gestion: 'Contribution + sous-dossiers, renommer, déplacer, supprimer, gérer les accès.',
};
export const MODE_LABELS: Record<AccessMode, [string, string]> = {
  inherit: ['Comme le dossier parent', 'Les personnes qui ont accès au dossier parent ont accès à celui-ci.'],
  members: ['Tous les membres (lecture)', 'Tout membre actif peut le consulter ; les droits du parent et ceux ajoutés ici s’appliquent aussi.'],
  restricted: ['Restreint', 'Uniquement les personnes et groupes autorisés ci-dessous (et les administrateurs).'],
};

export interface FolderNode {
  id: number;
  parent_id: number | null;
  name: string;
  description: string | null;
  color: string;
  icon: string;
  access_mode: AccessMode;
  position: number;
  deleted_at: string | null;
}

const MAX_DEPTH = 40;

/** Calcul pur (testé) : dossiers vivants et niveau de chacun pour une personne. */
export function computeLevels(folders: FolderNode[], grants: Map<number, Level>, librarian: boolean): { alive: Set<number>; levels: Map<number, Level> } {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const aliveMemo = new Map<number, boolean>();
  const isAlive = (id: number, depth = 0): boolean => {
    const memo = aliveMemo.get(id);
    if (memo !== undefined) return memo;
    const f = byId.get(id);
    const ok = !!f && !f.deleted_at && depth < MAX_DEPTH && (f.parent_id === null || isAlive(f.parent_id, depth + 1));
    aliveMemo.set(id, ok);
    return ok;
  };
  const alive = new Set(folders.filter((f) => isAlive(f.id)).map((f) => f.id));

  const levels = new Map<number, Level>();
  const level = (id: number, depth = 0): Level => {
    const memo = levels.get(id);
    if (memo !== undefined) return memo;
    const f = byId.get(id);
    if (!f || !alive.has(id) || depth >= MAX_DEPTH) return 0;
    let l: number = librarian ? 3 : grants.get(id) ?? 0;
    if (!librarian) {
      if (f.access_mode === 'members') l = Math.max(l, 1);
      if (f.access_mode !== 'restricted' && f.parent_id !== null) l = Math.max(l, level(f.parent_id, depth + 1));
    }
    levels.set(id, l as Level);
    return l as Level;
  };
  for (const id of alive) level(id);
  return { alive, levels };
}

const rankSql = "MAX(CASE fa.level WHEN 'gestion' THEN 3 WHEN 'contribution' THEN 2 ELSE 1 END)";

export async function loadFolders(): Promise<FolderNode[]> {
  return all<FolderNode>('SELECT id, parent_id, name, description, color, icon, access_mode, position, deleted_at FROM folders ORDER BY position, lower(name), id');
}

/** Accès accordés à une personne (directement ou via ses groupes), par dossier. */
export async function loadGrants(userId: number): Promise<Map<number, Level>> {
  const rows = await all<{ folder_id: number; lvl: number }>(
    `SELECT fa.folder_id, ${rankSql} AS lvl FROM folder_access fa
     WHERE fa.user_id = ? OR fa.group_id IN (SELECT group_id FROM group_members WHERE user_id = ?)
     GROUP BY fa.folder_id`,
    userId, userId,
  );
  return new Map(rows.map((r) => [r.folder_id, r.lvl as Level]));
}

export const isLibrarian = (role: Role): boolean => role === 'admin' || role === 'bibliothecaire';

/** Vue de l'arborescence pour une personne : tout ce qui est nécessaire aux pages et aux contrôles. */
export class Access {
  readonly user: Pick<User, 'id' | 'role'>;
  readonly byId: Map<number, FolderNode>;
  readonly alive: Set<number>;
  readonly levels: Map<number, Level>;
  private readonly kids = new Map<number | null, FolderNode[]>();

  constructor(user: Pick<User, 'id' | 'role'>, folders: FolderNode[], grants: Map<number, Level>) {
    this.user = user;
    this.byId = new Map(folders.map((f) => [f.id, f]));
    const { alive, levels } = computeLevels(folders, grants, isLibrarian(user.role));
    this.alive = alive;
    this.levels = levels;
    for (const f of folders) {
      if (!alive.has(f.id)) continue;
      const list = this.kids.get(f.parent_id) ?? [];
      list.push(f);
      this.kids.set(f.parent_id, list);
    }
  }

  get librarian(): boolean {
    return isLibrarian(this.user.role);
  }

  level(id: number | null | undefined): Level {
    return id ? this.levels.get(id) ?? 0 : 0;
  }

  can(id: number | null | undefined, min: Level): boolean {
    return this.level(id) >= min;
  }

  folder(id: number | null | undefined): FolderNode | undefined {
    return id && this.alive.has(id) ? this.byId.get(id) : undefined;
  }

  /** Sous-dossiers vivants (tous, sans filtre de droits). */
  children(id: number | null): FolderNode[] {
    return this.kids.get(id) ?? [];
  }

  /** Sous-dossiers visibles par la personne. */
  visibleChildren(id: number | null): FolderNode[] {
    return this.children(id).filter((f) => this.can(f.id, 1));
  }

  /** Dossiers visibles dont le parent ne l'est pas : points d'entrée de la personne. */
  roots(): FolderNode[] {
    const out: FolderNode[] = [];
    for (const id of this.alive) {
      const f = this.byId.get(id)!;
      if (this.can(id, 1) && (f.parent_id === null || !this.can(f.parent_id, 1))) out.push(f);
    }
    return out.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name, 'fr'));
  }

  /** Ancêtres (de la racine au parent). */
  ancestors(id: number): FolderNode[] {
    const out: FolderNode[] = [];
    let cur = this.byId.get(id)?.parent_id ?? null;
    for (let i = 0; cur !== null && i < MAX_DEPTH; i++) {
      const f = this.byId.get(cur);
      if (!f) break;
      out.unshift(f);
      cur = f.parent_id;
    }
    return out;
  }

  /** Fil d'Ariane : uniquement les ancêtres visibles (un dossier partagé seul n'expose pas ses parents). */
  crumbs(id: number): FolderNode[] {
    const anc = this.ancestors(id);
    const firstHidden = anc.map((f) => this.can(f.id, 1)).lastIndexOf(false);
    return anc.slice(firstHidden + 1);
  }

  /** Chemin lisible « Réunions / 2026 / Bureau ». */
  pathLabel(id: number): string {
    const f = this.byId.get(id);
    return [...this.crumbs(id), ...(f ? [f] : [])].map((x) => x.name).join(' / ');
  }

  /** Identifiants des descendants vivants (sans le dossier lui-même). */
  descendants(id: number): number[] {
    const out: number[] = [];
    const stack = [...this.children(id)];
    while (stack.length) {
      const f = stack.pop()!;
      out.push(f.id);
      stack.push(...this.children(f.id));
    }
    return out;
  }

  /** Dossiers vivants où la personne a au moins le niveau demandé. */
  idsWith(min: Level): number[] {
    return [...this.alive].filter((id) => this.can(id, min));
  }

  /** Liste pour un <select> : dossiers où la personne a au moins le niveau demandé, avec leur chemin. */
  options(min: Level, exclude: Set<number> = new Set()): [number, string][] {
    const out: [number, string][] = [];
    const walk = (parent: number | null) => {
      for (const f of this.children(parent)) {
        if (this.can(f.id, min) && !exclude.has(f.id)) out.push([f.id, this.pathLabel(f.id)]);
        walk(f.id);
      }
    };
    walk(null);
    return out;
  }
}

export async function loadAccess(user: Pick<User, 'id' | 'role'>): Promise<Access> {
  const [folders, grants] = await Promise.all([loadFolders(), isLibrarian(user.role) ? Promise.resolve(new Map<number, Level>()) : loadGrants(user.id)]);
  return new Access(user, folders, grants);
}

/** Liste SQL d'identifiants pour « = ANY(string_to_array(?, ',')::bigint[]) » ('0' si vide). */
export const idList = (ids: Iterable<number>): string => [...ids].join(',') || '0';
