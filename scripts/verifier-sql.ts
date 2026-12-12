/**
 * Vérifie le script SQL sur une base locale : ré-exécution sans erreur ni doublon,
 * garde-fous de la base (suppression définitive, boucles d'arborescence, journaux en ajout seul).
 *   npm run db:local   (terminal 1)
 *   node scripts/verifier-sql.ts
 * Aucune donnée n'est conservée : tout se passe dans une transaction annulée.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.ts';
import { sql } from '../src/db/index.ts';

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(config.databaseUrl)) {
  console.error('Refus : ce script ne s’exécute que sur une base locale.');
  process.exit(1);
}

const file = path.join(config.root, 'supabase', 'migrations', '0001_bibliotheque.sql');
const expectError = async (label: string, fn: () => Promise<unknown>, re: RegExp) => {
  try {
    await sql.begin(async (t) => {
      await fn.call(null, t);
    });
    console.log(`  ✖ ${label} : AUCUNE erreur (attendu : refus)`);
    process.exitCode = 1;
  } catch (e) {
    const ok = re.test((e as Error).message);
    console.log(`  ${ok ? '✔' : '✖'} ${label} : ${(e as Error).message}`);
    if (!ok) process.exitCode = 1;
  }
};

class Rollback extends Error {}

try {
  await sql.begin(async (t) => {
    const before = await t`select (select count(*) from folders)::int as folders, (select count(*) from groups)::int as groups, (select count(*) from settings)::int as settings, (select count(*) from folder_access)::int as access`;
    await t.unsafe(readFileSync(file, 'utf8')).simple();
    const after = await t`select (select count(*) from folders)::int as folders, (select count(*) from groups)::int as groups, (select count(*) from settings)::int as settings, (select count(*) from folder_access)::int as access`;
    const same = JSON.stringify(before[0]) === JSON.stringify(after[0]);
    console.log(`  ${same ? '✔' : '✖'} ré-exécution du script : ${same ? 'aucune erreur, aucun doublon' : `doublons ! ${JSON.stringify(before[0])} -> ${JSON.stringify(after[0])}`}`);
    if (!same) process.exitCode = 1;
    throw new Rollback();
  });
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
}

await expectError('suppression hors corbeille refusée', (t: any) => t`delete from folders where id = (select min(id) from folders)`, /corbeille/);
await expectError('dossier placé dans son propre sous-dossier refusé', async (t: any) => {
  const [p] = await t`select id from folders where parent_id is null order by id limit 1`;
  const [c] = await t`insert into folders (parent_id, name, access_mode) values (${p.id}, 'enfant-test', 'inherit') returning id`;
  await t`update folders set parent_id = ${c.id} where id = ${p.id}`;
}, /lui-même|sous-dossiers/);
await expectError('dossier racine « hérite » refusé', (t: any) => t`insert into folders (name, access_mode) values ('racine-test', 'inherit')`, /check|contrainte|constraint/i);
await expectError('nom en double dans un même dossier refusé', async (t: any) => {
  await t`insert into folders (name, access_mode) values ('doublon-test', 'restricted')`;
  await t`insert into folders (name, access_mode) values ('DOUBLON-TEST', 'restricted')`;
}, /unique|duplicate|dupliqu/i);
await expectError('journal d’audit en ajout seul', async (t: any) => {
  await t`insert into audit_log (action) values ('test')`;
  await t`delete from audit_log`;
}, /ajout seul/);
await expectError('mots-clés en majuscules refusés', async (t: any) => {
  const [f] = await t`select id from folders order by id limit 1`;
  await t`insert into items (folder_id, kind, title, tags) values (${f.id}, 'note', 'x', array['Budget'])`;
}, /check|contrainte|constraint/i);

// Purge autorisée : la suppression d'un fichier alimente la file d'effacement du stockage
try {
  await sql.begin(async (t) => {
    const [f] = await t`select id from folders order by id limit 1`;
    const [i] = await t`insert into items (folder_id, kind, title) values (${f.id}, 'note', 'purge-test') returning id`;
    await t`insert into files (item_id, storage_key, original_name, ext, mime, media, size_bytes) values (${i.id}, ${`items/${i.id}/00000000-0000-0000-0000-000000000000.pdf`}, 'a.pdf', 'pdf', 'application/pdf', 'document', 10)`;
    await t`select set_config('app.purge', 'on', true)`;
    await t`delete from items where id = ${i.id}`;
    const [q] = await t`select count(*)::int as n from storage_deletions where storage_key like ${`items/${i.id}/%`}`;
    console.log(`  ${q.n === 1 ? '✔' : '✖'} purge : élément supprimé, fichier mis en file d’effacement du stockage (${q.n})`);
    if (q.n !== 1) process.exitCode = 1;
    throw new Rollback();
  });
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
}

await sql.end();
console.log(process.exitCode ? '\nÉCHEC de la vérification.' : '\nScript SQL vérifié.');
