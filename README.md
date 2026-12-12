# Bibliothèque : replays de réunions, enregistrements, comptes rendus et notes

Application sécurisée pour gérer la grande bibliothèque de l'association : dossiers à créer, organiser, déplacer et supprimer, replays vidéo et audio, enregistrements, comptes rendus, notes et documents, **accessibles uniquement aux personnes autorisées**. Même charte graphique, même architecture et même socle de sécurité que **Socius** (gestion de l'ASBL) : Node.js + Express, rendu côté serveur, PostgreSQL Supabase, Supabase Storage, Vercel, migrations automatiques.

## Déploiement : Supabase + Vercel

1. **Supabase** : créez un **projet dédié** (région Europe). Ne réutilisez pas celui de Socius ou de la Communauté : l'installation y est refusée par sécurité.
   Script SQL : [supabase/migrations/0001_bibliotheque.sql](supabase/migrations/0001_bibliotheque.sql), à coller dans *SQL Editor › New query › Run* (ré-exécutable sans risque). Facultatif : il est appliqué automatiquement au build Vercel. Il crée aussi le bucket **privé** `bibliotheque`.
2. **Vercel** : importez ce dépôt et renseignez les variables de [.env.example](.env.example) :
   - `DATABASE_URL` : chaîne « Transaction pooler » (port 6543) ;
   - `SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` : stockage des fichiers (la clé reste côté serveur) ;
   - `SECRET_KEY` et `CRON_SECRET` : à générer (commandes dans le fichier) ;
   - SMTP : recommandé (invitations, abonnements).
3. **Déployez.** Le build exécute `npm run migrate`, puis compile.
4. **Premier administrateur**, depuis votre PC avec la même `DATABASE_URL` dans `.env` :
   ```powershell
   npm run create-admin -- vous@votre-asbl.be "Prénom Nom"
   ```

**Taille des vidéos.** Les fichiers vont directement du navigateur à Supabase (Vercel limite les requêtes à 4,5 Mo), en envoi reprenable par blocs de 6 Mo au-delà de 6 Mo, avec repli automatique. L'offre gratuite de Supabase limite chaque fichier à 50 Mo : pour des replays, passez en offre payante et relevez la limite (*Storage › Settings*), puis réglez *Paramètres › Taille maximale*.

**Migrations automatiques.** Toute évolution du schéma va dans un nouveau fichier `supabase/migrations/0002_….sql`, sans modifier un fichier déjà appliqué. Chaque migration est appliquée une fois, dans une transaction, sous verrou.

**Tâche quotidienne** (Vercel Cron, `/taches/quotidiennes`) : purge de la corbeille après le délai de conservation (fichiers compris), des envois abandonnés, des sessions expirées ; envoi des e-mails en attente.

## Fonctionnalités

| Domaine | Fonctions |
|---|---|
| **Dossiers** | Arborescence (20 niveaux), couleurs et icônes, création, renommage, déplacement (boucles impossibles), corbeille, abonnement par e-mail |
| **Accès** | Par dossier : *comme le parent*, *tous les membres* ou *restreint* ; droits *lecture*, *contribution* ou *gestion* donnés à une personne ou à un **groupe** ; page « Qui a accès ? » |
| **Éléments** | Réunion, vidéo, audio, enregistrement, compte rendu, note, document ; date, lieu, participants, mots-clés, brouillon ou publié, téléchargement autorisé ou non, épinglage |
| **Replays** | Lecteur vidéo/audio, vitesse 0,75× à 2×, reprise là où l'on s'était arrêté, chapitres horodatés (ordre du jour), lien renouvelé automatiquement |
| **Notes et comptes rendus** | Rédaction en Markdown sûr, **versions précédentes** consultables et restaurables |
| **Fichiers** | Glisser-déposer, plusieurs fichiers, progression, reprise après coupure, vérification de la taille et de la signature binaire |
| **Recherche** | Plein texte en français (titres, notes, participants), mots-clés, noms de fichiers, dossiers |
| **Administration** | Utilisateurs (invitation uniquement), rôles, groupes, consultations (export CSV), paramètres, journal d'audit, historique des données, journal des e-mails |

## Sécurité

- Socle Socius : scrypt, verrouillage après 5 échecs, double authentification (obligatoire pour l'équipe par défaut, ou pour tous), sessions opaques, CSRF, CSP stricte, en-têtes de sécurité.
- **Droits vérifiés par le serveur** à chaque accès ; un élément interdit répond « introuvable » (son existence n'est pas révélée).
- **Fichiers privés** : bucket sans aucune politique publique, liens signés de courte durée délivrés après contrôle des droits, chemins aléatoires, liste blanche de formats (HTML, SVG, scripts refusés).
- **Base de données** : tables fermées à l'API publique (RLS sans politique), contraintes sur chaque champ, **suppression définitive refusée hors purge de la corbeille**, file d'effacement du stockage alimentée par la base (aucun fichier orphelin), journaux en ajout seul.
- **Traçabilité** : qui a consulté, lu, ouvert ou téléchargé quoi, et quand.

## Développement local

Prérequis : Node.js 24 ou plus récent.

```powershell
npm install
```

```powershell
$env:PGLITE_PORT='5460'; npm run db:local
```

Dans un second terminal, avec `.env` contenant `DATABASE_URL=postgres://postgres@127.0.0.1:5460/postgres`, `DATABASE_POOL_MAX=1`, `PORT=3300` et `BASE_URL=http://localhost:3300` :

```powershell
npm run migrate
```

```powershell
npm run seed
```

```powershell
npm start
```

Sans `SUPABASE_URL`, les fichiers sont stockés sur le disque local (développement uniquement). Comptes de démonstration : voir [src/db/seed.ts](src/db/seed.ts).

```powershell
npm run typecheck
```

```powershell
npm test
```

```powershell
npm run db:verify
```

`db:verify` contrôle sur la base locale que le script SQL est ré-exécutable et que les garde-fous de la base fonctionnent.
