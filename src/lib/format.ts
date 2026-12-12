const numFmt = new Intl.NumberFormat('fr-BE');
export const num = (n: number | null | undefined): string => numFmt.format(n ?? 0);

const pad = (n: number) => String(n).padStart(2, '0');
const TZ = 'Europe/Brussels';

/** Horodatage texte UTC 'AAAA-MM-JJ HH:MM:SS' (format stocké en base). */
export function sqlNow(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString().slice(0, 19).replace('T', ' ');
}

const tsToDate = (value: string): Date => new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);

/** Horodatage UTC -> date/heure locale Europe/Brussels. */
export function fmtDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const d = tsToDate(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString('fr-BE', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short' });
}

export function fmtDate(value: string | null | undefined): string {
  if (!value) return '—';
  const d = tsToDate(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('fr-BE', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' });
}

/** « il y a 5 min », « hier », « 3 déc. » */
export function timeAgo(value: string | null | undefined): string {
  if (!value) return '';
  const d = tsToDate(value);
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (Number.isNaN(s)) return '';
  if (s < 60) return "à l'instant";
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  if (s < 86_400) return `il y a ${Math.floor(s / 3600)} h`;
  if (s < 2 * 86_400) return 'hier';
  if (s < 7 * 86_400) return `il y a ${Math.floor(s / 86_400)} j`;
  return d.toLocaleDateString('fr-BE', { timeZone: TZ, day: 'numeric', month: 'short', ...(s > 300 * 86_400 ? { year: 'numeric' } : {}) });
}

// ---------------------------------------------------------------------------
// Dates de réunion (stockées 'AAAA-MM-JJ' et 'HH:MM', heure de Bruxelles)
// ---------------------------------------------------------------------------
export const isDate = (v: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) && v >= '1900-01-01' && v <= '2200-12-31';
};

export const isTime = (v: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

/** Aujourd'hui à Bruxelles, 'AAAA-MM-JJ'. */
export const localToday = (): string => localNow().slice(0, 10);

/** « mardi 9 décembre 2026 à 18:30 » (ou sans heure) */
export function fmtMeetingDate(date: string | null | undefined, time?: string | null, withDay = true): string {
  if (!date || !isDate(date)) return '';
  const [y, m, d] = date.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${withDay ? `${DAYS[wd]} ` : ''}${d} ${MONTHS[m - 1]} ${y}${time && isTime(time) ? ` à ${time}` : ''}`;
}

/** « 9 déc. 2026 » */
export function fmtShortDate(date: string | null | undefined): string {
  if (!date || !isDate(date)) return '';
  const [y, m, d] = date.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
}

/** Maintenant, en heure locale de Bruxelles, au format 'AAAA-MM-JJTHH:MM'. */
export function localNow(): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export const isLocalDateTime = (v: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return false;
  const d = new Date(`${v}:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

/** Heure locale de Bruxelles -> instant UTC (gère l'heure d'été). */
export function brusselsToUtc(local: string): Date {
  const guess = new Date(`${local}:00Z`);
  const offsetAt = (d: Date) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(d)
        .map((x) => [x.type, x.value]),
    );
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - d.getTime();
  };
  const first = new Date(guess.getTime() - offsetAt(guess));
  return new Date(guess.getTime() - offsetAt(first));
}

const DAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const MONTHS_SHORT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

/** 'AAAA-MM-JJTHH:MM' -> « mardi 9 décembre 2026 à 18:30 » */
export function fmtEventDate(local: string | null | undefined, withDay = true): string {
  if (!local || !isLocalDateTime(local)) return local ?? '—';
  const [date, time] = local.split('T');
  const [y, m, d] = date.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${withDay ? `${DAYS[wd]} ` : ''}${d} ${MONTHS[m - 1]} ${y} à ${time}`;
}

export function eventDay(local: string): { day: string; month: string } {
  const [, m, d] = local.slice(0, 10).split('-').map(Number);
  return { day: String(d), month: MONTHS_SHORT[m - 1] ?? '' };
}

export const pad2 = pad;

// ---------------------------------------------------------------------------
// Textes
// ---------------------------------------------------------------------------
export function slugify(s: string, fallback = 'espace'): string {
  return (
    s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/, '') || fallback
  );
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => [...w][0]!.toUpperCase())
    .join('');
}

/** Extrait court d'un texte Markdown (sans syntaxe), pour les listes et les e-mails. */
export function excerpt(md: string, max = 220): string {
  const text = md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>#~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : text;
}

export const plural = (n: number, one: string, many: string): string => `${num(n)} ${n > 1 ? many : one}`;

// ---------------------------------------------------------------------------
// Tailles et durées
// ---------------------------------------------------------------------------
const dec = new Intl.NumberFormat('fr-BE', { maximumFractionDigits: 1 });

/** 1536 -> « 1,5 Ko », 2 147 483 648 -> « 2 Go » */
export function fmtBytes(n: number | null | undefined): string {
  const v = Math.max(0, Number(n) || 0);
  if (v < 1024) return `${v} o`;
  const units = ['Ko', 'Mo', 'Go', 'To'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return `${dec.format(x)} ${units[i]}`;
}

/** 3723 -> « 1:02:03 », 125 -> « 2:05 » (lecteur, chapitres) */
export function fmtClock(seconds: number | null | undefined): string {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** 3723 -> « 1 h 02 », 125 -> « 2 min » */
export function fmtDuration(seconds: number | null | undefined): string {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h} h ${pad(m)}`;
  return m ? `${m} min` : `${s} s`;
}

/** « 1:02:03 », « 12:30 » ou « 90 » -> secondes (null si invalide). */
export function parseClock(v: string): number | null {
  const t = v.trim();
  if (!/^\d{1,3}(:\d{1,2}){0,2}$/.test(t)) return null;
  const parts = t.split(':').map(Number);
  if (parts.slice(1).some((p) => p > 59)) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}
