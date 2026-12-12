import { escapeHtml, SafeHtml } from './html.ts';

/**
 * Markdown restreint et sûr pour les publications, commentaires et messages.
 * Le texte est d'abord échappé en entier : aucune balise HTML saisie par un membre ne passe.
 * Pris en charge : paragraphes, retours à la ligne, **gras**, *italique*, ~~barré~~, `code`,
 * blocs ```code```, titres (#, ##), listes (-, 1.), citations (>), séparateur (---),
 * liens [texte](https://…) et adresses http(s) nues. Les liens s'ouvrent dans un nouvel onglet,
 * sans transmettre l'adresse de la page (noreferrer) et marqués « ugc nofollow ».
 */

const LINK_ATTRS = 'rel="nofollow ugc noopener noreferrer" target="_blank"';
const FENCE = /^(&#96;){3}/; // ``` une fois échappé
const SAFE_URL = /^(https?:\/\/|mailto:)[^\s<>"']+$/i;

function inline(escaped: string): string {
  const tokens: string[] = [];
  const keep = (htmlOut: string) => `\u0000${tokens.push(htmlOut) - 1}\u0000`;

  let s = escaped
    // `code` (le caractère ` a été échappé en &#96;)
    .replace(/&#96;((?:(?!&#96;)[^\n])+)&#96;/g, (_, code: string) => keep(`<code>${code}</code>`))
    // [texte](url)
    .replace(/\[([^\]\n]{1,300})\]\(([^)\s]{1,1000})\)/g, (all, text: string, url: string) => {
      const decoded = url.replace(/&amp;/g, '&');
      if (!SAFE_URL.test(decoded)) return all;
      return keep(`<a href="${url}" ${LINK_ATTRS}>${text}</a>`);
    })
    // adresses nues
    .replace(/(^|[\s(])(https?:\/\/[^\s<>()"']{2,1000}[^\s<>()"'.,;:!?])/g, (_, pre: string, url: string) =>
      `${pre}${keep(`<a href="${url}" ${LINK_ATTRS}>${url.length > 70 ? `${url.slice(0, 67)}…` : url}</a>`)}`);

  s = s
    .replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([^~\n]+?)(?<=\S)~~/g, '<del>$1</del>');

  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => tokens[Number(i)] ?? '');
}

export function renderMarkdown(src: string | null | undefined): SafeHtml {
  if (!src) return new SafeHtml('');
  const lines = escapeHtml(src.replace(/\r\n?/g, '\n').replace(/\u0000/g, '')).split('\n');
  const out: string[] = [];
  let para: string[] = [];
  let list: { type: 'ul' | 'ol'; items: string[] } | null = null;
  let quote: string[] = [];

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.type}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.type}>`);
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`);
    quote = [];
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (FENCE.test(trimmed)) {
      flushAll();
      const code: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i].trim())) code.push(lines[i++]);
      out.push(`<pre><code>${code.join('\n')}</code></pre>`);
      continue;
    }
    if (!trimmed) {
      flushAll();
      continue;
    }
    const h = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (h) {
      flushAll();
      out.push(h[1].length === 3 ? `<h4>${inline(h[2])}</h4>` : `<h3>${inline(h[2])}</h3>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      flushAll();
      out.push('<hr>');
      continue;
    }
    const q = /^&gt;\s?(.*)$/.exec(trimmed);
    if (q) {
      flushPara();
      flushList();
      quote.push(q[1]);
      continue;
    }
    const ul = /^[-*•]\s+(.+)$/.exec(trimmed);
    const ol = /^\d{1,3}[.)]\s+(.+)$/.exec(trimmed);
    if (ul || ol) {
      flushPara();
      flushQuote();
      const type = ul ? 'ul' : 'ol';
      if (list && list.type !== type) flushList();
      list ??= { type, items: [] };
      list.items.push((ul ?? ol)![1]);
      continue;
    }
    flushList();
    flushQuote();
    para.push(trimmed);
  }
  flushAll();
  return new SafeHtml(out.join('\n'));
}
