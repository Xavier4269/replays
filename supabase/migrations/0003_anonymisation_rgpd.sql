-- =============================================================================
-- Bibliothèque : ANONYMISATION (au lieu de la suppression) du compte d'une personne qui a supprimé
-- son compte sur le portail. Appliqué automatiquement au déploiement ; ré-exécutable.
--
-- Pourquoi : supprimer la ligne users déclenchait les liaisons ON DELETE (SET NULL sur
-- items.created_by, files.uploaded_by, folders.created_by… : les dépôts perdaient leur auteur).
-- Le compte est désormais GARDÉ mais vidé de toute donnée personnelle : dépôts et journal des
-- consultations restent rattachés à « Compte supprimé ». Les accès, groupes, abonnements et
-- favoris (droits et préférences, pas de l'historique) sont retirés.
-- Aucune donnée de cette application n'est soumise à une obligation légale de conservation.
-- Remplace effacer_compte_portail de 0002_effacement_portail.sql.
-- =============================================================================

create or replace function forbid_change() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' and tg_table_name in ('audit_log', 'access_log', 'data_history')
     and current_setting('app.effacement_rgpd', true) = 'on' then
    return new;
  end if;
  raise exception 'Table % en ajout seul : modification et suppression interdites', tg_table_name;
end $$;

create or replace function rgpd_garder(j jsonb, cles text[]) returns jsonb
language sql immutable as $$
  select case when j is null or jsonb_typeof(j) <> 'object' then j
              else coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(j) e where e.key = any(cles)), '{}'::jsonb) end
$$;

create or replace function anonymiser_compte(p_user bigint, p_origine text default 'portail') returns jsonb
language plpgsql set search_path = public as $$
declare
  u           record;
  v_libelle   text := 'Compte supprimé #' || p_user;
  v_nom       text := 'Compte supprimé';
  v_email     text := 'supprime-' || p_user || '@compte-supprime.invalid';
  v_garder    text[] := array['id', 'role', 'status', 'created_at'];
begin
  select id, email, name into u from users where id = p_user for update;
  if not found or u.email = v_email then
    return jsonb_build_object('trouve', false);
  end if;
  perform set_config('app.effacement_rgpd', 'on', true);

  -- Droits et préférences du compte, e-mails, compteurs anti-abus, sessions et jetons
  delete from group_members where user_id = p_user;
  delete from folder_access where user_id = p_user;
  delete from folder_subscriptions where user_id = p_user;
  delete from favorites where user_id = p_user;
  delete from email_outbox where user_id = p_user or to_email = u.email;
  delete from rate_limits where strpos(key, u.email) > 0;
  delete from sessions where user_id = p_user;
  delete from user_tokens where user_id = p_user;

  -- Le compte reste (auteur des dépôts, consultations) sans aucune donnée personnelle
  update users
     set email = v_email, name = v_nom, password_hash = null, status = 'suspended', avatar_color = null,
         notify_email = 0, totp_secret_enc = null, totp_enabled = 0, totp_last_step = 0, failed_logins = 0,
         locked_until = null, suspended_reason = 'Données effacées à la demande de la personne',
         last_login_at = null, last_seen_at = null, password_changed_at = null, updated_at = now_text()
   where id = p_user;

  -- Journaux : les lignes restent, l'identité est remplacée
  update audit_log set user_label = v_libelle, ip = null where user_id = p_user;
  update access_log set user_label = v_libelle, ip = null where user_id = p_user;
  update audit_log
     set details = replace(replace(details, u.email, v_email), to_json(u.name)::text, to_json(v_nom)::text)
   where details is not null and ((entity = 'user' and entity_id = p_user) or strpos(details, u.email) > 0);
  update data_history set app_user = v_libelle where app_user like '%#' || p_user or strpos(app_user, u.email) > 0;
  update data_history set old_data = rgpd_garder(old_data, v_garder), new_data = rgpd_garder(new_data, v_garder)
   where table_name = 'users' and row_id = p_user::text;
  if u.email !~ '["\\]' then
    update data_history
       set old_data = replace(replace(old_data::text, u.email, v_email), to_json(u.name)::text, to_json(v_nom)::text)::jsonb,
           new_data = replace(replace(new_data::text, u.email, v_email), to_json(u.name)::text, to_json(v_nom)::text)::jsonb
     where strpos(coalesce(old_data::text, '') || coalesce(new_data::text, ''), u.email) > 0
        or strpos(coalesce(old_data::text, '') || coalesce(new_data::text, ''), to_json(u.name)::text) > 0;
  end if;

  insert into audit_log (user_label, action, entity, entity_id, details)
  values ('RGPD', 'rgpd.anonymisation', 'user', p_user, json_build_object('origine', p_origine)::text);
  return jsonb_build_object('trouve', true, 'mode', 'anonymise');
end $$;

-- Appelée par src/lib/portal-deletions.ts pour les comptes supprimés sur le portail
create or replace function effacer_compte_portail(p_user bigint) returns jsonb
language sql set search_path = public as $$ select anonymiser_compte(p_user, 'portail') $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function anonymiser_compte(bigint, text), effacer_compte_portail(bigint), rgpd_garder(jsonb, text[])
      from anon, authenticated, public;
  end if;
end $$;
