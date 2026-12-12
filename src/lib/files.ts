import { randomUUID } from 'node:crypto';

/**
 * Types de fichiers acceptés (liste blanche) : le type MIME enregistré et transmis au stockage
 * est déduit de l'extension, jamais de ce que déclare le navigateur. Les formats exécutables
 * ou interprétés par le navigateur (HTML, SVG, XML, JavaScript…) sont refusés.
 */
export type Media = 'video' | 'audio' | 'document' | 'image';

export const FILE_TYPES: Record<string, { mime: string; media: Media }> = {
  // Vidéo
  mp4: { mime: 'video/mp4', media: 'video' },
  m4v: { mime: 'video/mp4', media: 'video' },
  mov: { mime: 'video/quicktime', media: 'video' },
  webm: { mime: 'video/webm', media: 'video' },
  mkv: { mime: 'video/x-matroska', media: 'video' },
  // Audio
  mp3: { mime: 'audio/mpeg', media: 'audio' },
  m4a: { mime: 'audio/mp4', media: 'audio' },
  aac: { mime: 'audio/aac', media: 'audio' },
  wav: { mime: 'audio/wav', media: 'audio' },
  ogg: { mime: 'audio/ogg', media: 'audio' },
  oga: { mime: 'audio/ogg', media: 'audio' },
  opus: { mime: 'audio/ogg', media: 'audio' },
  flac: { mime: 'audio/flac', media: 'audio' },
  weba: { mime: 'audio/webm', media: 'audio' },
  // Documents
  pdf: { mime: 'application/pdf', media: 'document' },
  doc: { mime: 'application/msword', media: 'document' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', media: 'document' },
  odt: { mime: 'application/vnd.oasis.opendocument.text', media: 'document' },
  rtf: { mime: 'application/rtf', media: 'document' },
  txt: { mime: 'text/plain; charset=utf-8', media: 'document' },
  md: { mime: 'text/plain; charset=utf-8', media: 'document' },
  csv: { mime: 'text/csv; charset=utf-8', media: 'document' },
  vtt: { mime: 'text/vtt; charset=utf-8', media: 'document' },
  srt: { mime: 'text/plain; charset=utf-8', media: 'document' },
  xls: { mime: 'application/vnd.ms-excel', media: 'document' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', media: 'document' },
  ods: { mime: 'application/vnd.oasis.opendocument.spreadsheet', media: 'document' },
  ppt: { mime: 'application/vnd.ms-powerpoint', media: 'document' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', media: 'document' },
  odp: { mime: 'application/vnd.oasis.opendocument.presentation', media: 'document' },
  // Images
  png: { mime: 'image/png', media: 'image' },
  jpg: { mime: 'image/jpeg', media: 'image' },
  jpeg: { mime: 'image/jpeg', media: 'image' },
  webp: { mime: 'image/webp', media: 'image' },
  gif: { mime: 'image/gif', media: 'image' },
};

export const ACCEPT_ATTR = Object.keys(FILE_TYPES).map((e) => `.${e}`).join(',');

/** Extension en minuscules ('' si absente ou non autorisée). */
export function allowedExt(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  const ext = m ? m[1].toLowerCase() : '';
  return ext in FILE_TYPES ? ext : '';
}

/** Nom d'origine nettoyé (affichage et nom du téléchargement) : sans chemin ni caractère de contrôle. */
export function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '').replace(/\s+/g, ' ').trim();
  const chars = [...clean];
  if (chars.length <= 200) return clean || 'fichier';
  const ext = allowedExt(clean);
  return `${chars.slice(0, 190).join('')}${ext ? `.${ext}` : ''}`;
}

/** Chemin aléatoire de l'objet dans le bucket : impossible à deviner, sans le nom d'origine. */
export const newStorageKey = (itemId: number, ext: string): string => `items/${itemId}/${randomUUID()}.${ext}`;

const ascii = (b: Buffer, start: number, len: number) => b.subarray(start, start + len).toString('latin1');

/**
 * Vérifie la signature binaire (premiers octets) d'un fichier envoyé : un fichier renommé
 * (ex. un exécutable en .mp4) est refusé et effacé du stockage.
 */
export function signatureMatches(ext: string, head: Buffer): boolean {
  if (!head.length) return false;
  const isFtyp = ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(ascii(head, 4, 4));
  const ebml = head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3;
  const id3 = ascii(head, 0, 3) === 'ID3';
  switch (ext) {
    case 'mp4': case 'm4v': case 'mov': case 'm4a':
      return isFtyp;
    case 'webm': case 'mkv': case 'weba':
      return ebml;
    case 'mp3':
      return id3 || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
    case 'aac':
      return id3 || (head[0] === 0xff && (head[1] & 0xf6) === 0xf0);
    case 'wav':
      return ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WAVE';
    case 'ogg': case 'oga': case 'opus':
      return ascii(head, 0, 4) === 'OggS';
    case 'flac':
      return ascii(head, 0, 4) === 'fLaC' || id3;
    case 'pdf':
      return ascii(head, 0, Math.min(head.length, 1024)).includes('%PDF-');
    case 'docx': case 'xlsx': case 'pptx': case 'odt': case 'ods': case 'odp':
      return head.length >= 4 && head.readUInt32BE(0) === 0x504b0304;
    case 'doc': case 'xls': case 'ppt':
      return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    case 'rtf':
      return ascii(head, 0, 5) === '{\\rtf';
    case 'txt': case 'md': case 'csv': case 'vtt': case 'srt':
      return !head.includes(0x00);
    case 'png':
      return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'jpg': case 'jpeg':
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'webp':
      return ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP';
    case 'gif':
      return ascii(head, 0, 4) === 'GIF8';
    default:
      return false;
  }
}
