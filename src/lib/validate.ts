import { isDate, isLocalDateTime, isTime } from './format.ts';

export const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-zA-Z]{2,}$/;

type Opts = { required?: boolean; max?: number; label?: string };

/** Lecture et validation des champs d'un formulaire (req.body). */
export class Form {
  readonly body: Record<string, unknown>;
  readonly errors: Record<string, string> = {};

  constructor(body: unknown) {
    this.body = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }

  get ok(): boolean {
    return Object.keys(this.errors).length === 0;
  }

  raw(key: string): string {
    const v = this.body[key];
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : '';
    return typeof v === 'string' ? v : '';
  }

  list(key: string): string[] {
    const v = this.body[key];
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    return typeof v === 'string' ? [v] : [];
  }

  error(key: string, message: string): void {
    this.errors[key] ??= message;
  }

  /** Texte d'une ligne : espaces normalisés, caractères de contrôle retirés. */
  text(key: string, opts: Opts = {}): string | null {
    const v = this.raw(key).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    const max = opts.max ?? 200;
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    const chars = [...v];
    if (chars.length > max) this.error(key, `${max} caractères maximum.`);
    return chars.length > max ? chars.slice(0, max).join('') : v;
  }

  /** Texte long (multi-ligne) : retours à la ligne conservés et normalisés. */
  longText(key: string, opts: Opts = {}): string | null {
    const v = this.raw(key)
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/\n{4,}/g, '\n\n\n')
      .trim();
    const max = opts.max ?? 5000;
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    const chars = [...v];
    if (chars.length > max) this.error(key, `${max} caractères maximum.`);
    return chars.length > max ? chars.slice(0, max).join('') : v;
  }

  email(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, { ...opts, max: 254 });
    if (v && !EMAIL_RE.test(v)) this.error(key, 'Adresse e-mail invalide.');
    return v ? v.toLowerCase() : null;
  }

  datetime(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, opts);
    if (v && !isLocalDateTime(v)) this.error(key, 'Date et heure invalides.');
    return v;
  }

  date(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, { ...opts, max: 10 });
    if (v && !isDate(v)) {
      this.error(key, 'Date invalide.');
      return null;
    }
    return v;
  }

  time(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, { ...opts, max: 5 });
    if (v && !isTime(v)) {
      this.error(key, 'Heure invalide (HH:MM).');
      return null;
    }
    return v;
  }

  /** Mots-clés séparés par des virgules : minuscules, 40 caractères, 20 maximum, sans doublon. */
  tags(key: string): string[] {
    const list = [...new Set(this.raw(key).split(/[,;\n]+/)
      .map((t) => t.replace(/[\u0000-\u001f\u007f#]/g, '').replace(/\s+/g, ' ').trim().toLowerCase())
      .filter(Boolean))];
    if (list.some((t) => [...t].length > 40)) this.error(key, 'Mots-clés : 40 caractères maximum chacun.');
    if (list.length > 20) this.error(key, '20 mots-clés maximum.');
    return list.filter((t) => [...t].length <= 40).slice(0, 20);
  }

  /** Adresse web http(s) (https obligatoire si httpsOnly). */
  url(key: string, opts: Opts & { httpsOnly?: boolean } = {}): string | null {
    const v = this.text(key, { ...opts, max: opts.max ?? 500 });
    if (!v) return null;
    try {
      const u = new URL(v);
      if (!(u.protocol === 'https:' || (!opts.httpsOnly && u.protocol === 'http:')) || /[\s"<>]/.test(v) || u.username || u.password) throw new Error();
      return u.toString();
    } catch {
      this.error(key, opts.httpsOnly ? 'Adresse https:// attendue.' : 'Adresse web invalide (https://…).');
      return null;
    }
  }

  int(key: string, opts: Opts & { min?: number; max?: number } = {}): number | null {
    const v = this.raw(key).trim();
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    const n = Number(v);
    if (!Number.isInteger(n)) {
      this.error(key, 'Nombre entier attendu.');
      return null;
    }
    if (opts.min !== undefined && n < opts.min) this.error(key, `Minimum ${opts.min}.`);
    if (opts.max !== undefined && n > opts.max) this.error(key, `Maximum ${opts.max}.`);
    return n;
  }

  number(key: string, opts: Opts & { min?: number; max?: number } = {}): number | null {
    const v = this.raw(key).trim().replace(',', '.');
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) {
      this.error(key, 'Nombre attendu.');
      return null;
    }
    if (opts.min !== undefined && n < opts.min) this.error(key, `Minimum ${opts.min}.`);
    if (opts.max !== undefined && n > opts.max) this.error(key, `Maximum ${opts.max}.`);
    return n;
  }

  bool(key: string): boolean {
    const v = this.raw(key);
    return v === '1' || v === 'on' || v === 'true';
  }

  oneOf<T extends string>(key: string, values: readonly T[], opts: Opts = {}): T | null {
    const v = this.raw(key).trim();
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    if (!(values as readonly string[]).includes(v)) {
      this.error(key, 'Valeur invalide.');
      return null;
    }
    return v as T;
  }

  color(key: string, fallback = '#4f46e5'): string {
    const v = this.raw(key).trim();
    return /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : fallback;
  }
}

export const toInt = (v: unknown, fallback = 0): number => {
  const n = Number(Array.isArray(v) ? v[0] : v);
  return Number.isSafeInteger(n) ? n : fallback;
};

/** Identifiant numérique d'un paramètre d'URL (0 si invalide). */
export const idParam = (v: unknown): number => {
  const s = String(v ?? '');
  return /^[1-9]\d{0,14}$/.test(s) ? Number(s) : 0;
};

export const qs = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
