import { Router } from 'express';
import { setting } from '../db/index.ts';
import { html } from '../lib/html.ts';
import { publicPage } from '../views/layout.ts';

const r = Router();

// ---------------------------------------------------------------------------
// Protection des données (RGPD)
// ---------------------------------------------------------------------------
r.get('/confidentialite', (req, res) => {
  const org = setting('org_name');
  const contact = setting('org_email');
  res.send(publicPage(req, res, 'Protection des données', html`
    <div class="hero"><h1>Protection des données</h1><p>Comment ${org} traite vos données personnelles (RGPD).</p></div>
    <section class="card"><div class="card-body prose">
      <h2>Responsable du traitement</h2>
      <p>L'association qui gère ${org}${contact ? html`, joignable à <a href="mailto:${contact}">${contact}</a>` : ''}.</p>
      <h2>Données traitées</h2>
      <ul>
        <li>Compte : nom, adresse e-mail, mot de passe (haché, jamais lisible), préférences, appartenance à des groupes.</li>
        <li>Contenus : réunions, enregistrements vidéo et audio, comptes rendus, notes et documents déposés dans la bibliothèque, avec leur auteur et leurs dates.</li>
        <li>Les enregistrements de réunions peuvent contenir la voix et l'image des participants : ils ne sont accessibles qu'aux personnes autorisées sur le dossier concerné.</li>
        <li>Sécurité et traçabilité : journal des connexions, des actions et des consultations (qui a lu, écouté ou téléchargé quoi, et quand), avec l'adresse IP.</li>
      </ul>
      <h2>Finalités et base légale</h2>
      <p>Conserver et partager la mémoire de l'association avec les personnes autorisées (intérêt légitime et exécution des missions de l'association), assurer la sécurité et la traçabilité des accès (obligation de sécurité).</p>
      <h2>Destinataires</h2>
      <p>Uniquement les personnes autorisées sur chaque dossier. Les données ne sont ni vendues ni cédées. Hébergement : Vercel (application) et Supabase (base de données et fichiers, Union européenne). Les fichiers sont stockés dans un espace privé et ne sont lisibles que par des liens temporaires délivrés après contrôle des droits.</p>
      <h2>Durée de conservation</h2>
      <p>Les contenus sont conservés tant que l'association en a l'usage. Un élément supprimé reste ${setting('trash_days') || '30'} jours dans la corbeille, puis il est effacé définitivement, fichiers compris. Les journaux de sécurité sont conservés à des fins de preuve.</p>
      <h2>Vos droits</h2>
      <p>Accès, rectification, effacement, opposition, portabilité : depuis <em>Mon profil</em> (export de vos données) ou en écrivant à l'association. Vous pouvez introduire une réclamation auprès de l'Autorité de protection des données (Belgique).</p>
      <h2>Sécurité</h2>
      <p>Connexion chiffrée (HTTPS), mots de passe hachés (scrypt), double authentification, droits contrôlés par le serveur à chaque accès, fichiers privés et liens temporaires, journaux en ajout seul.</p>
    </div></section>
  `));
});

export default r;
