/**
 * Données de démonstration (développement local uniquement).
 *   npm run seed
 * Comptes créés (mot de passe commun : DEMO_PASSWORD ci-dessous) :
 *   demo@bibliotheque.test     administrateur
 *   biblio@bibliotheque.test   bibliothécaire
 *   marie@bibliotheque.test    membre du groupe « Conseil d'administration »
 *   karim@bibliotheque.test    membre, gestionnaire du dossier « Bureau »
 *   lucas@bibliotheque.test    membre sans accès particulier
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, storageRemote } from '../config.ts';
import { newStorageKey } from '../lib/files.ts';
import { localToday, sqlNow } from '../lib/format.ts';
import { hashPassword } from '../lib/security.ts';
import { localPath } from '../lib/storage.ts';
import { get, run, scalar, sql } from './index.ts';
import { migrate } from './migrate.ts';

export const DEMO_PASSWORD = 'Demo-Bibliotheque-2026!';

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(config.databaseUrl) && !process.argv.includes('--force')) {
  console.error('Refus : la base n’est pas locale. Les données de démonstration ne doivent pas aller en production (ajoutez --force si c’est voulu).');
  process.exit(1);
}

await migrate();
if (await scalar<number>("SELECT COUNT(*) FROM users WHERE email LIKE '%@bibliotheque.test'")) {
  console.log('Données de démonstration déjà présentes.');
  await sql.end();
  process.exit(0);
}

const hash = await hashPassword(DEMO_PASSWORD);
const ids: Record<string, number> = {};
const people: [string, string, string, string][] = [
  ['demo', 'Camille Dupont', 'admin', '#4f46e5'],
  ['biblio', 'Thomas Lambert', 'bibliothecaire', '#0ea5e9'],
  ['marie', 'Marie Peeters', 'membre', '#10b981'],
  ['karim', 'Karim Benali', 'membre', '#f59e0b'],
  ['lucas', 'Lucas Janssens', 'membre', '#ec4899'],
];
for (const [key, name, role, color] of people) {
  ids[key] = (await run(
    "INSERT INTO users (email, name, password_hash, role, status, avatar_color, password_changed_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    `${key}@bibliotheque.test`, name, hash, role, color, sqlNow(),
  )).id;
}

const folder = async (name: string) => (await get<{ id: number }>('SELECT id FROM folders WHERE name = ? AND deleted_at IS NULL ORDER BY id LIMIT 1', name))!.id;
const ca = (await get<{ id: number }>("SELECT id FROM groups WHERE lower(name) = lower('Conseil d''administration')"))!.id;
await run('INSERT INTO group_members (group_id, user_id) VALUES (?, ?), (?, ?) ON CONFLICT DO NOTHING', ca, ids.marie, ca, ids.demo);

const reunions = await folder('Réunions');
const year = await folder(localToday().slice(0, 4));
const formations = await folder('Formations et conférences');
const caFolder = await folder('Conseil d\'administration');
const bureau = (await run("INSERT INTO folders (parent_id, name, description, color, icon, access_mode, position) VALUES (?, 'Bureau', 'Réunions hebdomadaires du bureau.', '#f59e0b', 'briefcase', 'restricted', 2)", reunions)).id;
await run("INSERT INTO folder_access (folder_id, user_id, level) VALUES (?, ?, 'gestion')", bureau, ids.karim);
await run("INSERT INTO folder_access (folder_id, user_id, level) VALUES (?, ?, 'contribution')", year, ids.marie);
await run("INSERT INTO folder_subscriptions (user_id, folder_id) VALUES (?, ?)", ids.marie, reunions);

const item = async (folderId: number, kind: string, title: string, extra: { body?: string; date?: string; time?: string; description?: string; participants?: string; tags?: string[]; by?: number; location?: string } = {}) =>
  (await run(
    `INSERT INTO items (folder_id, kind, title, description, body, meeting_date, meeting_time, location, participants, tags, created_by, updated_by, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, string_to_array(?, ','), ?, ?, ?)`,
    folderId, kind, title, extra.description ?? null, extra.body ?? '', extra.date ?? null, extra.time ?? null, extra.location ?? null, extra.participants ?? null,
    (extra.tags ?? []).join(','), extra.by ?? ids.biblio, extra.by ?? ids.biblio, sqlNow(),
  )).id;

const y = localToday().slice(0, 4);
const ag = await item(year, 'reunion', `Assemblée générale ordinaire ${y}`, {
  date: `${y}-03-14`, time: '19:00', location: 'Salle polyvalente et visioconférence',
  description: 'Rapport d’activités, comptes annuels, budget et élection du conseil d’administration.',
  participants: 'Camille Dupont, Thomas Lambert, Marie Peeters, Karim Benali et 38 membres',
  tags: ['assemblée générale', 'budget', 'élections'],
  body: '# Ordre du jour\n1. Accueil et approbation du procès-verbal précédent\n2. Rapport d’activités\n3. Comptes annuels et décharge\n4. Budget de l’année\n5. Élection des administrateurs\n\n## Décisions\n- Les comptes sont **approuvés à l’unanimité**.\n- Le budget est adopté (2 abstentions).\n- Marie Peeters est élue administratrice.\n\n> Prochaine assemblée : mars de l’année prochaine.',
});
await item(year, 'compte_rendu', 'Compte rendu — réunion de rentrée', {
  date: `${y}-09-05`, tags: ['rentrée', 'planning'],
  body: '## Présents\nCamille, Thomas, Marie, Karim\n\n## Points abordés\n- Calendrier des activités du trimestre\n- Recrutement de bénévoles\n- Mise en ligne de la bibliothèque des replays\n\n## Actions\n- [Thomas] publier les replays des formations\n- [Marie] préparer l’assemblée de printemps',
});
await item(formations, 'video', 'Formation : prise de parole en public', { date: `${y}-05-20`, description: 'Atelier de 2 heures animé par un formateur bénévole.', tags: ['formation', 'communication'] });
await item(formations, 'note', 'Ressources utiles pour les nouveaux bénévoles', { body: '- Charte des bénévoles\n- Procédure de remboursement des frais\n- Contacts utiles', tags: ['bénévoles'] });
await item(caFolder, 'reunion', 'Conseil d’administration — juin', { date: `${y}-06-12`, time: '18:30', tags: ['conseil'], body: 'Points confidentiels du conseil d’administration.', by: ids.demo });
await item(bureau, 'enregistrement', 'Réunion du bureau — enregistrement', { date: localToday(), tags: ['bureau'], by: ids.karim });

// Fichiers de démonstration (stockage local uniquement) : un audio de 20 s et un PDF
if (!storageRemote()) {
  const addFile = async (itemId: number, name: string, ext: string, mime: string, media: string, data: Buffer, duration: number | null) => {
    const key = newStorageKey(itemId, ext);
    mkdirSync(path.dirname(localPath(key)), { recursive: true });
    writeFileSync(localPath(key), data);
    return (await run(
      "INSERT INTO files (item_id, storage_key, original_name, ext, mime, media, size_bytes, duration_seconds, status, ready_at, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)",
      itemId, key, name, ext, mime, media, data.length, duration, sqlNow(), ids.biblio,
    )).id;
  };
  // WAV 8 kHz mono : quelques notes douces
  const rate = 8000, seconds = 20, n = rate * seconds;
  const wav = Buffer.alloc(44 + n * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 2, 40);
  const notes = [262, 330, 392, 523];
  for (let i = 0; i < n; i++) {
    const f = notes[Math.floor(i / (rate * 5)) % notes.length];
    wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * f * i) / rate) * 6000 * Math.min(1, (n - i) / rate)), 44 + i * 2);
  }
  const audio = await addFile(ag, 'AG-enregistrement.wav', 'wav', 'audio/wav', 'audio', wav, seconds);
  await run("INSERT INTO chapters (file_id, at_seconds, title) VALUES (?, 0, 'Accueil'), (?, 5, 'Rapport d’activités'), (?, 10, 'Comptes annuels'), (?, 15, 'Élections')", audio, audio, audio, audio);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 66>>stream\nBT /F1 22 Tf 72 760 Td (Proces-verbal de l assemblee generale) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
  await addFile(ag, 'PV-assemblee-generale.pdf', 'pdf', 'application/pdf', 'document', pdf, null);
}

await run("INSERT INTO access_log (user_id, user_label, ip, item_id, action) VALUES (?, 'Marie Peeters <marie@bibliotheque.test>', '127.0.0.1', ?, 'view')", ids.marie, ag);
console.log(`Démonstration prête. Mot de passe des comptes *@bibliotheque.test : ${DEMO_PASSWORD}`);
await sql.end();
process.exit(0);
