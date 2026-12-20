# SOCIAX : base de données du serveur

Contenu du dossier :

| Fichier | Rôle |
|---|---|
| `sociax-database.sql` | Crée toutes les tables du serveur (67 tables, 11 fonctions). **C'est le fichier à donner à l'IA.** |
| `sociax-mise-a-jour-v0.5.sql` | **Pour une base déjà installée** : ajoute seulement les nouveautés de la version 0.5, sans rien supprimer, relançable sans risque. |
| `GUIDE-BASE-DE-DONNEES.md` | **À lire en premier** : quel fichier utiliser, dans quel ordre, comment vérifier, texte prêt à donner à ChatGPT. |
| `sociax-selftest.sql` | Test automatique : il vérifie les règles importantes puis annule tout. Il ne laisse aucune donnée. |
| `sociax-logo.svg` | Logo provisoire : un « S » formé de deux bulles de discussion. |

## Installation (par l'IA ou la personne qui gère le serveur)

Base PostgreSQL 13 ou plus récente, **vide** :

```
psql -v ON_ERROR_STOP=1 -f sociax-database.sql "postgresql://UTILISATEUR@HOTE:5432/NOM_BASE"
psql -v ON_ERROR_STOP=1 -f sociax-selftest.sql "postgresql://UTILISATEUR@HOTE:5432/NOM_BASE"
```

Le premier fichier est une seule transaction : s'il y a une erreur, rien n'est créé et on peut relancer.
Le mot de passe se donne par la variable `PGPASSWORD` ou le gestionnaire de secrets, jamais dans un fichier.

## Ce que la base garantit elle-même

- Les numéros de messages sont dans l'ordre, par discussion.
- Un @pseudo est unique sur tout SOCIAX, personnes, groupes et canaux confondus.
- Les UX ne peuvent pas devenir négatives. Rejouer la même demande de paiement ne crédite pas deux fois.
- Le journal des UX ne peut ni être modifié ni être effacé.
- Les paiements sont uniquement en euros, en centimes.
- Un compte n'est jamais supprimé : `anonymize_user(id)` l'anonymise (RGPD).

## Ce que le serveur doit faire (la base ne le fait pas)

- Vérifier les droits à chaque requête (qui a le droit de lire quelle discussion).
- Envoyer les messages en temps réel (WebSocket). La base prévient le serveur avec `LISTEN sociax_chat_events`.
- Garder en mémoire (Redis ou équivalent) : « en train d'écrire », « en ligne », signalisation des appels.
- Stocker les fichiers dans un stockage d'objets (S3 compatible) et mettre leurs informations dans `media`.
- Purger `chat_events` de plus de 30 jours, les statuts expirés, les codes de connexion expirés.
- Brancher les prestataires de paiement (tables `payment_providers`, `payments`, `payment_events`) : tous sont désactivés au départ.

## Pas encore dans cette version

Discussions secrètes de bout en bout, sujets de forum, discussions vocales de groupe, mini-applications, comptes professionnels.
