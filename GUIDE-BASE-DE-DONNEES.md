# SOCIAX : guide de la base de données (version 0.5)

À lire en entier avant de toucher à la base. Ce guide est écrit pour une personne qui n'est pas développeur, et pour l'IA (ChatGPT) à qui tu le donnes.

## 1. Les fichiers SQL : lequel utiliser ?

| Ta situation | Fichier à exécuter | Ce qu'il fait |
|---|---|---|
| **Base toute neuve et vide** (première installation) | `sociax-database.sql` | Crée TOUT : 67 tables, 11 fonctions, les réglages de départ. |
| **Base SOCIAX déjà installée** (n'importe quelle version 0.1 à 0.4) | `sociax-mise-a-jour-v0.5.sql` | Ajoute seulement ce qui manque (8 nouvelles tables, quelques colonnes). Ne supprime rien, ne touche à aucune donnée. |
| Vérification (facultatif, sur une base neuve) | `sociax-selftest.sql` | Teste les règles importantes puis annule tout. Ne laisse aucune donnée. |

**Règle d'or : un seul des deux premiers fichiers. Jamais les deux.**

- Si tu n'es pas sûr : regarde si la base contient déjà des tables SOCIAX. Commande : `psql "<adresse>" -c "\dt sociax.*"`. S'il y a une liste de tables (`users`, `chats`, `messages`…), la base est déjà installée : utilise la **mise à jour**. Si la réponse est « Did not find any relation », la base est vide : utilise `sociax-database.sql`.
- Les deux fichiers sont écrits en **une seule transaction** : si une erreur survient, **rien n'est changé**. On peut corriger et relancer.
- La mise à jour peut être relancée sans risque (elle ignore ce qui existe déjà). Je l'ai vérifié : une base v0.3 + la mise à jour (lancée deux fois) donne exactement la même structure qu'une base neuve, et les données existantes sont conservées.

## 2. Avant de commencer

1. **Fais une sauvegarde** (obligatoire si la base contient déjà des données) :
   ```
   pg_dump "<adresse de la base>" -Fc -f sauvegarde-avant-v0.5.dump
   ```
2. PostgreSQL **13 ou plus récent** (l'extension `pg_trgm` est utilisée : sur Supabase, Neon, Railway, etc. elle est disponible).
3. L'utilisateur qui exécute le fichier doit pouvoir créer des tables (le propriétaire de la base ou « postgres »). Ce n'est **pas** l'utilisateur que le serveur utilisera ensuite (voir l'étape 4).
4. Le mot de passe ne s'écrit **jamais** dans un fichier ni dans un message : on le passe avec la variable `PGPASSWORD` ou la fenêtre de l'hébergeur.

## 3. Exécuter le fichier

**Base neuve :**
```
psql -v ON_ERROR_STOP=1 -f sociax-database.sql "<adresse de la base>"
psql -v ON_ERROR_STOP=1 -f sociax-selftest.sql "<adresse de la base>"
```

**Base déjà installée :**
```
psql -v ON_ERROR_STOP=1 -f sociax-mise-a-jour-v0.5.sql "<adresse de la base>"
```

`-v ON_ERROR_STOP=1` est important : il arrête tout à la première erreur.
Si l'hébergeur propose un éditeur SQL dans son site (Supabase « SQL Editor », Neon « SQL Editor »…), on peut y coller le contenu du fichier : le résultat est le même.

## 4. Les droits du serveur (étape souvent oubliée)

Le serveur SOCIAX ne doit pas se connecter avec le compte administrateur : on lui crée un compte limité. **À refaire après chaque mise à jour**, parce que les nouvelles tables doivent recevoir les droits (sinon le serveur affichera « permission denied » sur les nouvelles fonctions).

Remplace `MOT_DE_PASSE_A_CHOISIR` par un mot de passe long, **uniquement dans la fenêtre de l'hébergeur, sans le noter dans un fichier** :

```sql
-- première fois seulement
CREATE ROLE sociax_app LOGIN PASSWORD 'MOT_DE_PASSE_A_CHOISIR';
ALTER ROLE sociax_app SET search_path = sociax, public;

-- à chaque installation ou mise à jour
GRANT USAGE ON SCHEMA sociax TO sociax_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sociax TO sociax_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA sociax TO sociax_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA sociax TO sociax_app;
REVOKE UPDATE, DELETE ON sociax.ux_transactions FROM sociax_app;   -- le journal des UX ne se modifie jamais
REVOKE DELETE ON sociax.users FROM sociax_app;                     -- on anonymise les comptes, on ne les supprime pas
```

L'adresse de connexion du serveur (variable `DATABASE_URL`) utilise ensuite `sociax_app`.

## 5. Vérifier que tout est bon

```sql
-- doit afficher 67
SELECT count(*) FROM information_schema.tables WHERE table_schema = 'sociax';

-- doit afficher les 8 tables de la version 0.5 (8 lignes)
SELECT table_name FROM information_schema.tables WHERE table_schema = 'sociax'
 AND table_name IN ('bot_updates','bot_callback_queries','bot_inline_queries','chat_topics','secret_chats','secret_messages','group_calls','group_call_participants')
 ORDER BY 1;

-- doit afficher 3 lignes : premium_prices_ux, limits_free, limits_premium
SELECT key FROM sociax.app_settings WHERE key IN ('premium_prices_ux','limits_free','limits_premium');
```
Pour une mise à jour d'une base qui avait déjà du contenu, le nombre de tables peut être différent de 67 seulement si tu as ajouté toi-même d'autres tables : le plus important est que la deuxième requête renvoie bien les 8 lignes.

## 6. Ce que la mise à jour v0.5 ajoute

| Nouveauté | Tables / colonnes |
|---|---|
| Robots (jetons, mises à jour, boutons, webhook) | `bots.webhook_secret`, `bot_updates`, `bot_callback_queries` |
| Robots : mode « inline » (@robot texte) | `bot_inline_queries` |
| Forums (sujets) | `chats.is_forum`, `messages.topic_id`, `chat_topics` |
| Chats secrets (chiffrés de bout en bout) | `secret_chats`, `secret_messages` |
| Appels de groupe et directs | `group_calls`, `group_call_participants` |
| Premium et limites de fichiers | 3 lignes dans `app_settings` |
| Paiement de test (désactivé) | 1 ligne dans `payment_providers` (`test`) |
| Autocollants : index de recherche | `messages_sender_stickers_idx` |

Les autocollants animés, emojis personnalisés, administration, exports et statistiques n'ont besoin d'aucune table de plus.

## 7. Après l'installation : réglages à faire (par l'IA, une seule fois)

**a) Donner les droits d'administrateur à ton compte** (pour voir « Administration » dans le menu du site). Remplace le numéro par le tien, au format international :
```sql
UPDATE sociax.users SET is_staff = true WHERE phone_e164 = '+228XXXXXXXX';
```
Ton compte doit exister (inscris-toi d'abord sur le site).

**b) Les paiements restent désactivés** tant qu'aucun prestataire n'est branché. Le fournisseur « test » (`code = 'test'`) ne sert qu'à essayer sur un serveur de développement : **ne l'active jamais en production** (le serveur le refuse de toute façon en mode production).

**c) Modifier les prix de Premium** (en UX, par durée) sans toucher au code :
```sql
UPDATE sociax.app_settings SET value = '{"1m":500,"3m":1350,"6m":2400,"12m":4200}', updated_at = now() WHERE key = 'premium_prices_ux';
```

**d) Modifier la taille maximale des fichiers** (en Mo, gratuit / Premium) :
```sql
UPDATE sociax.app_settings SET value = '{"upload_mb":25}',  updated_at = now() WHERE key = 'limits_free';
UPDATE sociax.app_settings SET value = '{"upload_mb":100}', updated_at = now() WHERE key = 'limits_premium';
```
(Le serveur applique en plus sa propre limite maximale, variable `MAX_UPLOAD_BYTES`, 100 Mo par défaut.)

## 8. À ne JAMAIS faire

- Ne jamais exécuter `sociax-database.sql` sur une base déjà utilisée (il échouerait sans rien changer, mais ne le tente pas).
- Ne jamais supprimer le schéma `sociax` ni exécuter `DROP` / `TRUNCATE` sur ces tables.
- Ne jamais modifier ni effacer des lignes de `ux_transactions` (le journal de l'argent) ni de `payments`.
- Ne jamais écrire le mot de passe de la base dans un fichier, un message, un dépôt GitHub ou une capture d'écran.
- Ne jamais mettre sur GitHub : le fichier `.env`, un mot de passe, une clé de service Firebase, une clé de prestataire de paiement.

## 9. Texte à copier-coller à ChatGPT

> Voici un guide (`GUIDE-BASE-DE-DONNEES.md`) et deux fichiers SQL pour une base PostgreSQL nommée « SOCIAX ». Ma base est **[NEUVE ET VIDE / DÉJÀ INSTALLÉE — choisis une seule réponse]**.
> Suis le guide dans l'ordre : 1) fais ou demande une sauvegarde si la base contient des données ; 2) exécute **un seul** fichier SQL avec `psql -v ON_ERROR_STOP=1` (`sociax-database.sql` si la base est neuve, `sociax-mise-a-jour-v0.5.sql` si elle est déjà installée) ; 3) exécute les droits de l'étape 4 pour le compte `sociax_app` ; 4) lance les trois vérifications de l'étape 5 et montre-moi les résultats ; 5) applique l'étape 7a avec mon numéro de téléphone.
> Ne m'invente pas d'autres commandes, ne supprime rien, ne fais aucun `DROP`, et ne me demande jamais d'écrire un mot de passe dans un fichier. Si une erreur apparaît, arrête-toi, copie-moi le message exact et explique-moi en français simple ce qui s'est passé avant de continuer.
