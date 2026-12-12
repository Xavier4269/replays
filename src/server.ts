/** Serveur local (développement ou hébergement classique). Sur Vercel, c'est api/index.js qui sert l'application. */
import { config, smtpEnabled, storageRemote } from './config.ts';
import { loadSettings, scalar } from './db/index.ts';
import { migrate } from './db/migrate.ts';
import { processOutbox } from './lib/mailer.ts';
import { portalEnabled } from './lib/portal-sso.ts';
import { processStorageDeletions } from './services/library.ts';
import app, { housekeeping } from './app.ts';

await migrate();
await loadSettings();

const safe = (name: string, fn: () => Promise<unknown>) => () => void fn().catch((e) => console.error(`Tâche ${name} :`, (e as Error).message));
setInterval(safe('e-mails', processOutbox), 30_000).unref();
setInterval(safe('stockage', processStorageDeletions), 60_000).unref();
setInterval(safe('nettoyage', async () => { await loadSettings(); await housekeeping(); }), 60 * 60_000).unref();
setTimeout(safe('démarrage', async () => { await housekeeping(); await processOutbox(); }), 3_000).unref();

app.listen(config.port, async () => {
  console.log(`\n  Bibliothèque démarrée : ${config.baseUrl}`);
  console.log(`  Environnement : ${config.isProd ? 'production' : 'développement'} · Stockage : ${storageRemote() ? `Supabase (bucket « ${config.storage.bucket} »)` : 'disque local'} · SMTP : ${smtpEnabled() ? 'actif' : 'désactivé (journal)'} · Portail : ${portalEnabled() ? 'relié' : 'non relié'}`);
  if (!(await scalar('SELECT COUNT(*) FROM users'))) console.log('  Aucun utilisateur : lancez `npm run create-admin` ou `npm run seed` (données de démonstration).');
  console.log('');
});
