import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { sql } from './index.ts';

const DIR = path.join(config.root, 'supabase', 'migrations');

/**
 * Applique, dans l'ordre, les fichiers supabase/migrations/NNNN_nom.sql pas encore appliqués.
 * Verrou consultatif : deux déploiements simultanés ne migrent jamais en même temps.
 * Chaque migration s'exécute dans une transaction (tout ou rien).
 */
export async function migrate(log = console.log): Promise<string[]> {
  const files = readdirSync(DIR).filter((f) => /^\d{4}_[\w-]+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  await sql.begin(async (t) => {
    await t`select pg_advisory_xact_lock(727276)`;
    // Garde-fou : jamais dans la base de Socius, de la communauté ni d'une autre application
    const [foreign] = await t`select
      exists (select 1 from information_schema.tables where table_schema = 'public' and table_name in ('member_types', 'invoices', 'payment_requests', 'spaces')) as sibling,
      exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'users')
        and not exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'folders') as other_app`;
    if (foreign?.sibling) {
      throw new Error("DATABASE_URL pointe vers la base de Socius ou de la communauté. La bibliothèque doit avoir son propre projet Supabase : créez-en un et utilisez sa chaîne de connexion.");
    }
    if (foreign?.other_app) {
      throw new Error("DATABASE_URL pointe vers la base d'une autre application (table users sans dossiers de bibliothèque). Utilisez le projet Supabase dédié à la bibliothèque.");
    }
    await t`create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await t`select version from schema_migrations`).map((r) => r.version as string));
    for (const file of files) {
      if (done.has(file)) continue;
      log(`  migration ${file}…`);
      await t.unsafe(readFileSync(path.join(DIR, file), 'utf8')).simple();
      await t`insert into schema_migrations (version) values (${file})`;
      applied.push(file);
    }
  });
  log(applied.length ? `  ${applied.length} migration(s) appliquée(s).` : '  Base à jour, aucune migration en attente.');
  return applied;
}

// Exécution directe : npm run migrate
if (process.argv[1] && path.resolve(process.argv[1]).replace(/\.(ts|js)$/, '') === path.resolve(import.meta.filename).replace(/\.(ts|js)$/, '')) {
  await migrate()
    .then(() => sql.end())
    .catch(async (err) => {
      console.error('Échec de la migration :', err.message);
      await sql.end();
      process.exit(1);
    });
}
