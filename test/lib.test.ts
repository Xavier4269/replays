import { test } from 'node:test';
import assert from 'node:assert/strict';

// Ces tests n'utilisent pas la base (la connexion n'est jamais ouverte)
process.env.DATA_DIR = `./data-test-${process.pid}`;
process.env.DATABASE_URL ??= 'postgres://test@localhost:5432/test';

const { escapeHtml, html, raw } = await import('../src/lib/html.ts');
const { renderMarkdown } = await import('../src/lib/markdown.ts');
const sec = await import('../src/lib/security.ts');
const fmt = await import('../src/lib/format.ts');
const { Form, idParam } = await import('../src/lib/validate.ts');
const { toPg } = await import('../src/db/index.ts');
const { safeNext } = await import('../src/lib/auth.ts');
const files = await import('../src/lib/files.ts');
const { Access, computeLevels } = await import('../src/services/access.ts');
const { parseChapters } = await import('../src/routes/files.ts');
const { csvCell } = await import('../src/routes/admin.ts');

// ---------------------------------------------------------------------------
// Droits d'accès aux dossiers
// ---------------------------------------------------------------------------
type Mode = 'inherit' | 'members' | 'restricted';
const F = (id: number, parent_id: number | null, access_mode: Mode, deleted_at: string | null = null) =>
  ({ id, parent_id, name: `D${id}`, description: null, color: '#4f46e5', icon: 'folder', access_mode, position: 0, deleted_at });

//  1 Réunions (tous les membres)
//  ├─ 2 2026 (hérite)
//  │   └─ 3 Bureau (restreint)
//  │       └─ 4 Archives (hérite)
//  └─ 5 Ouvert (tous les membres)
//  6 Conseil (restreint)
//  └─ 7 Public du conseil (tous les membres)
//  8 Corbeille (tous les membres, supprimé)
//  └─ 9 Enfant (hérite)
const tree = [
  F(1, null, 'members'), F(2, 1, 'inherit'), F(3, 2, 'restricted'), F(4, 3, 'inherit'), F(5, 1, 'members'),
  F(6, null, 'restricted'), F(7, 6, 'members'), F(8, null, 'members', '2026-01-01 10:00:00'), F(9, 8, 'inherit'),
];

test('droits : héritage, « tous les membres » et dossiers restreints', () => {
  const { levels, alive } = computeLevels(tree, new Map(), false);
  assert.equal(levels.get(1), 1);
  assert.equal(levels.get(2), 1, 'hérite de la lecture du parent');
  assert.equal(levels.get(3), 0, 'restreint : aucun accès sans autorisation');
  assert.equal(levels.get(4), 0, 'hérite d’un dossier restreint');
  assert.equal(levels.get(6), 0);
  assert.equal(levels.get(7), 1, 'ouvert à tous même sous un dossier restreint');
  assert.ok(!alive.has(8) && !alive.has(9), 'corbeille : le dossier et ses descendants ne sont plus accessibles');
  assert.equal(levels.get(9), undefined);
});

test('droits : autorisations directes, maximum et héritage vers les sous-dossiers', () => {
  const { levels } = computeLevels(tree, new Map([[3, 3], [2, 2], [6, 1], [1, 2]]), false);
  assert.equal(levels.get(1), 2, 'contribution accordée à la racine');
  assert.equal(levels.get(2), 2, 'contribution accordée');
  assert.equal(levels.get(3), 3, 'gestion accordée sur le restreint');
  assert.equal(levels.get(4), 3, 'la gestion descend dans le sous-dossier qui hérite');
  assert.equal(levels.get(5), 2, '« tous les membres » hérite aussi du parent (max)');
  assert.equal(levels.get(7), 1);
});

test('droits : un restreint ne reçoit rien du parent, même la gestion', () => {
  const { levels } = computeLevels(tree, new Map([[1, 3]]), false);
  assert.equal(levels.get(2), 3);
  assert.equal(levels.get(3), 0);
});

test('droits : administrateurs et bibliothécaires gèrent tout (hors corbeille)', () => {
  const { levels } = computeLevels(tree, new Map(), true);
  for (const id of [1, 2, 3, 4, 5, 6, 7]) assert.equal(levels.get(id), 3);
  assert.equal(levels.get(8), undefined);
});

test('droits : arborescence corrompue (boucle) sans plantage ni accès', () => {
  const loop = [F(1, 2, 'inherit'), F(2, 1, 'inherit')];
  const { levels } = computeLevels(loop, new Map(), false);
  assert.ok((levels.get(1) ?? 0) === 0 && (levels.get(2) ?? 0) === 0);
});

test('vue d’arborescence : points d’entrée, fil d’Ariane, descendants', () => {
  const lib = new Access({ id: 5, role: 'membre' }, tree, new Map([[4, 1]]));
  assert.deepEqual(lib.roots().map((f) => f.id).sort(), [1, 4, 7], 'dossiers partagés seuls = points d’entrée');
  assert.deepEqual(lib.crumbs(4).map((f) => f.id), [], 'les parents restreints ne sont pas révélés');
  assert.deepEqual(lib.crumbs(2).map((f) => f.id), [1]);
  assert.deepEqual(lib.descendants(2).sort(), [3, 4]);
  assert.equal(lib.can(3, 1), false);
  assert.equal(lib.folder(8), undefined);
  const admin = new Access({ id: 1, role: 'admin' }, tree, new Map());
  assert.equal(admin.pathLabel(4), 'D1 / D2 / D3 / D4');
  assert.deepEqual(admin.options(3, new Set([2, 3, 4])).map(([id]) => id), [1, 5, 6, 7]);
});

// ---------------------------------------------------------------------------
// Fichiers
// ---------------------------------------------------------------------------
test('fichiers : liste blanche d’extensions et noms nettoyés', () => {
  assert.equal(files.allowedExt('Réunion AG.MP4'), 'mp4');
  assert.equal(files.allowedExt('cr.pdf'), 'pdf');
  assert.equal(files.allowedExt('page.html'), '');
  assert.equal(files.allowedExt('image.svg'), '');
  assert.equal(files.allowedExt('script.js'), '');
  assert.equal(files.allowedExt('sans-extension'), '');
  assert.equal(files.cleanFileName('C:\\Users\\x\\<b>"rapport".pdf'), 'brapport.pdf');
  assert.equal(files.cleanFileName('../../etc/passwd'), 'passwd');
  assert.match(files.newStorageKey(12, 'mp4'), /^items\/12\/[0-9a-f-]{36}\.mp4$/);
});

test('fichiers : signature binaire vérifiée', () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom')]);
  assert.ok(files.signatureMatches('mp4', mp4));
  assert.ok(files.signatureMatches('m4a', mp4));
  assert.ok(!files.signatureMatches('mp4', Buffer.from('MZ\x90\x00 exécutable')));
  assert.ok(files.signatureMatches('pdf', Buffer.from('%PDF-1.7\n')));
  assert.ok(!files.signatureMatches('pdf', Buffer.from('<html>')));
  assert.ok(files.signatureMatches('webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01])));
  assert.ok(files.signatureMatches('mp3', Buffer.from('ID3\x04')));
  assert.ok(files.signatureMatches('wav', Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')));
  assert.ok(files.signatureMatches('docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14])));
  assert.ok(files.signatureMatches('txt', Buffer.from('Bonjour')));
  assert.ok(!files.signatureMatches('txt', Buffer.from([0x41, 0x00, 0x42])));
  assert.ok(!files.signatureMatches('png', Buffer.alloc(0)));
});

test('chapitres : lecture des horodatages', () => {
  const list = parseChapters('0:00 Ouverture\n12:30 - Budget\n[1:05:00] Questions diverses\nligne sans temps\n12:30 Doublon\n99:99 invalide');
  assert.deepEqual(list, [{ at: 0, title: 'Ouverture' }, { at: 750, title: 'Doublon' }, { at: 3900, title: 'Questions diverses' }]);
  assert.equal(fmt.parseClock('1:02:03'), 3723);
  assert.equal(fmt.parseClock('90'), 90);
  assert.equal(fmt.parseClock('1:75'), null);
  assert.equal(fmt.fmtClock(3723), '1:02:03');
  assert.equal(fmt.fmtClock(125), '2:05');
});

test('formats : tailles, durées, dates de réunion', () => {
  assert.equal(fmt.fmtBytes(512), '512 o');
  assert.equal(fmt.fmtBytes(1536).replace(/\s/g, ' '), '1,5 Ko');
  assert.equal(fmt.fmtBytes(2 * 1024 ** 3).replace(/\s/g, ' '), '2 Go');
  assert.equal(fmt.fmtDuration(3723), '1 h 02');
  assert.equal(fmt.fmtDuration(125), '2 min');
  assert.ok(fmt.isDate('2026-02-28'));
  assert.ok(!fmt.isDate('2026-02-30'));
  assert.ok(fmt.isTime('23:59') && !fmt.isTime('24:00'));
  assert.equal(fmt.fmtMeetingDate('2026-12-10', '18:30'), 'jeudi 10 décembre 2026 à 18:30');
});

// ---------------------------------------------------------------------------
// Socle de sécurité (identique à Socius et à la Communauté)
// ---------------------------------------------------------------------------
test('html échappe toutes les interpolations', () => {
  const evil = '<script>alert("x")</script>';
  assert.equal(html`<p>${evil}</p>`.value, '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>');
  assert.equal(html`<a title="${"' onmouseover='x"}">`.value, '<a title="&#39; onmouseover=&#39;x">');
  assert.equal(html`${raw('<b>ok</b>')}`.value, '<b>ok</b>');
  assert.equal(escapeHtml('`'), '&#96;');
});

test('markdown : mise en forme et aucune injection HTML', () => {
  const out = renderMarkdown('**gras** et *italique*\n\n- un\n- deux').value;
  assert.match(out, /<strong>gras<\/strong>/);
  assert.match(out, /<ul><li>un<\/li><li>deux<\/li><\/ul>/);
  const evil = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)> [x](javascript:alert(1))').value;
  assert.ok(!/<script|<img|href="javascript/i.test(evil), evil);
});

test('mots de passe : scrypt et politique', async () => {
  const h = await sec.hashPassword('Une phrase de passe solide 2026');
  assert.ok(await sec.verifyPassword('Une phrase de passe solide 2026', h));
  assert.ok(!(await sec.verifyPassword('mauvais', h)));
  assert.ok(sec.passwordPolicyError('court'));
  assert.ok(sec.passwordPolicyError('bibliotheque'));
  assert.equal(sec.passwordPolicyError('Correct-Cheval-Agrafe-9'), null);
});

test('chiffrement AES-256-GCM et TOTP anti-rejeu', () => {
  const enc = sec.encrypt('JBSWY3DPEHPK3PXP')!;
  assert.equal(sec.decrypt(enc), 'JBSWY3DPEHPK3PXP');
  const secret = sec.newTotpSecret();
  const step = Math.floor(Date.now() / 30_000);
  assert.equal(sec.verifyTotp(secret, sec.totpAt(secret, step)), step);
  assert.equal(sec.verifyTotp(secret, sec.totpAt(secret, step), step), null);
});

test('requêtes : « ? » convertis hors chaînes littérales', () => {
  assert.equal(toPg("SELECT * FROM t WHERE a = ? AND b = '?' AND c = ?"), "SELECT * FROM t WHERE a = $1 AND b = '?' AND c = $2");
  assert.equal(toPg("x = ANY(string_to_array(?, ',')::bigint[]) AND y = ?"), "x = ANY(string_to_array($1, ',')::bigint[]) AND y = $2");
});

test('formulaires : mots-clés, dates, identifiants', () => {
  const f = new Form({ tags: ' Budget, AG ; budget,#élections\n', d: '2026-02-30', t: '18:30', id: '12' });
  assert.deepEqual(f.tags('tags'), ['budget', 'ag', 'élections']);
  assert.equal(f.date('d'), null);
  assert.ok(f.errors.d);
  assert.equal(f.time('t'), '18:30');
  assert.equal(idParam('12'), 12);
  assert.equal(idParam('12abc'), 0);
});

test('redirections : chemins locaux uniquement', () => {
  assert.equal(safeNext('/elements/12'), '/elements/12');
  assert.equal(safeNext('//evil.example'), '');
  assert.equal(safeNext('https://evil.example'), '');
});

test('export CSV : formules neutralisées', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('Marie'), '"Marie"');
  assert.equal(csvCell(null), '""');
});
