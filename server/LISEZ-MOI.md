# Serveur SOCIAX (version 0.1)

Programme Node.js (20 ou plus) qui parle à la base PostgreSQL de `../sociax-database.sql`. Les téléphones ne parlent qu'à lui.

## Installer et lancer

```
cd server
npm install
cp .env.example .env        # puis remplir les valeurs (voir le fichier)
npm start
```

Le serveur lit ses réglages dans les variables d'environnement. En production il refuse de démarrer si `CODE_PEPPER` est trop court ou si les SMS sont en mode « console ».

## Tester

```
npm test
```

Lance une base de test en mémoire, installe le SQL, démarre le serveur et joue 321 vérifications (autocollants, GIF, connexion, messages en direct, groupes, canaux, liens d'invitation, rôles, sondages, messages programmés, dossiers, recherche, fichiers, UX, statuts, appels, notifications, suppression de compte, sécurité). Aucune donnée réelle n'est touchée.

## Ce que ce serveur fait déjà

| Domaine | Détails |
|---|---|
| Connexion | Code SMS (6 chiffres, 5 min, 5 essais, 5 codes/heure/numéro), création du compte, jeton par appareil, liste et fermeture des appareils, mot de passe de validation en deux étapes |
| Profil | Nom, @pseudo unique, bio, photo, date de naissance, confidentialité (photo, bio, numéro, dernière connexion), contacts, blocage |
| Discussions | Privées, « Messages enregistrés », groupes, canaux (publication réservée aux administrateurs), membres, inviter, quitter, bannir |
| Messages | Envoyer, répondre, modifier, supprimer pour moi / pour tous, lu / non lu, réactions, épingler, sourdine, archive, mode lent, messages éphémères |
| Temps réel | WebSocket `/ws` : messages, modifications, suppressions, réactions, « en train d'écrire », rattrapage après coupure (`/chats/:id/events`) |
| Fichiers | Envoi, téléchargement avec lecture partielle (vidéos), accès réservé aux membres |
| Statuts | Publier (6, 12, 24 ou 48 h), audience (tous, contacts, amis proches, personnes choisies), fil, vues et réactions, garder sur le profil, supprimer. Le fichier suit les mêmes règles de visibilité |
| Appels | Audio et vidéo : sonnerie, accepter, refuser, raccrocher, occupé, manqué, reprise après coupure, journal et historique, ligne « appel » dans la discussion, identifiants TURN temporaires |
| Notifications | Firebase (Android) : message reçu pendant que l'application est fermée, appel entrant (réveil prioritaire) et annulation, appel manqué. Respecte la sourdine, les messages silencieux et le blocage ; supprime les jetons périmés |
| Autocollants et GIF | Paquets officiels (toujours disponibles) et paquets des utilisateurs (créer, ajouter des images PNG/WebP/JPEG/GIF, installer, rechercher, ouvrir par nom), récents, suggestion par emoji. GIF enregistrés, envoi depuis l'appareil, recherche Tenor ou Giphy (facultative, voir `GIF_PROVIDER`) : le GIF choisi est copié sur ton serveur. Les SVG envoyés par les utilisateurs sont refusés |
| UX | Solde, historique, forfaits en euros, cadeaux (sans double débit) |

## Pas encore fait (prochaines étapes)

- Appels de groupe et discussions vocales
- Autocollants animés (Lottie/vidéo), émojis personnalisés, réactions en autocollant
- Achat d'UX en euros : brancher un prestataire (tables `payments`, `payment_events` prêtes)
- Fichiers en gros volumes : remplacer le disque par un stockage S3 compatible, envoi en morceaux
- Notifications push Apple (iPhone) et navigateurs
- Plusieurs serveurs en parallèle : la diffusion en direct est en mémoire, il faudra Redis
- Administration / modération (signalements, bannissements)

## Autocollants et GIF : mise en route
1. Installer le paquet officiel (une seule fois) : `node tools/seed-stickers.mjs`
2. Recherche de GIF (facultatif) : crée une clé gratuite chez Tenor (Google) ou Giphy, puis dans `.env` :
   `GIF_PROVIDER=tenor` et `GIF_API_KEY=ta_clé`. Sans clé, les gens envoient des GIF depuis leur appareil et réutilisent ceux déjà reçus.
3. Les dessins du paquet officiel sont créés pour SOCIAX. Pour d'autres paquets, les utilisateurs les créent eux-mêmes (bouton + du panneau).

## Protocole WebSocket

1. Ouvrir `wss://HOTE/ws`
2. Envoyer `{"type":"auth","token":"sx_..."}` dans les 10 secondes → réponse `{"type":"ready"}`
3. Recevoir `{"type":"event","seq":12,"chat_id":3,"event":"new_message","message":{...}}`
4. Envoyer `{"type":"typing","chat_id":3}` quand la personne écrit ; `{"type":"ping"}` pour garder la connexion

Les événements possibles : `new_message`, `edit_message`, `delete_messages`, `reaction`, `pin`, `unpin`, `read`, `member_joined`, `member_left`, `chat_updated`.

## Sécurité en bref

- Jetons et codes SMS ne sont jamais stockés en clair (empreintes seulement).
- Chaque route vérifie que la personne est membre de la discussion avant de lire ou d'écrire.
- Erreurs uniformes : le détail technique ne sort jamais vers l'application.
- À mettre devant : HTTPS (Nginx, Caddy ou Cloudflare). Le serveur lui-même ne gère pas le chiffrement du transport.

## Appels : comment ça marche

Le serveur ne transporte pas le son ni l'image. Il fait sonner l'autre téléphone, relaie les messages de mise en relation (offre, réponse, candidats ICE, dont le contenu est défini par l'application) et garde le journal. Le son et l'image passent directement entre les deux téléphones, ou par un serveur TURN quand c'est impossible (réseaux mobiles stricts, très fréquent). **Sans serveur TURN, beaucoup d'appels échoueront** : installe coturn et renseigne `TURN_URLS` et `TURN_SECRET` (voir `.env.example`).

Messages envoyés par l'application sur le WebSocket : `call.invite`, `call.accept`, `call.decline`, `call.hangup`, `call.signal`, `call.diagnostics`. Le détail est en tête de `src/calls.js`.

Si l'appelé est hors ligne, l'appel sonne jusqu'à `CALL_RING_SECONDS` (45 s) : s'il se connecte pendant ce temps, l'appel lui arrive. Si l'appelé n'a aucun appareil connecté, le serveur envoie une notification push prioritaire pour réveiller son téléphone (voir ci-dessous), puis une notification d'annulation quand l'appel se termine.

## Notifications push : mise en route

1. Créer un projet Firebase (gratuit), y ajouter l'application Android SOCIAX.
2. Console Firebase > Paramètres du projet > Comptes de service > « Générer une nouvelle clé privée » : un fichier JSON. **Ne jamais le publier ni le mettre sur GitHub.** Le placer sur le serveur et renseigner `FCM_SERVICE_ACCOUNT_FILE`, `PUSH_DRIVER=fcm`.
3. Dans l'application Android : récupérer le jeton Firebase et l'envoyer à `PUT /push/token` avec `{"provider":"fcm","token":"..."}` après chaque connexion et à chaque renouvellement. `DELETE /push/token` à la déconnexion.
4. Messages reçus par l'application (tous les champs sont du texte) :
   - `{type:"message", chat_id, message_id, sender_id, kind}` : l'application récupère le message auprès du serveur puis affiche la notification.
   - `{type:"call", call_id, caller_id, is_video}` : ouvrir l'écran d'appel entrant (sur Android, utiliser un service au premier plan et une notification plein écran), se connecter au WebSocket pour recevoir l'offre.
   - `{type:"call_cancel", call_id, state}` : arrêter la sonnerie.

Par défaut, rien du contenu des messages ne passe par Google. Pour des notifications plus simples côté application, `PUSH_INCLUDE_PREVIEW=1` ajoute le nom et le début du texte, au prix de les confier à Google.

Limite actuelle : un seul exemplaire du serveur à la fois (sinon une notification partirait en double).


## Les bots : mise en route

Un bot est un programme (écrit par toi ou par d'autres) qui discute avec les utilisateurs comme une personne, avec des commandes (`/start`) et des boutons sous les messages.

**1. Créer le bot** : sur le site, menu → *Mes bots* → nom + pseudo qui finit par `bot`. Le **jeton** (ex. `3:AbC…`) s'affiche **une seule fois** : copie-le, garde-le secret. En cas de fuite : *Nouveau jeton* (l'ancien cesse de marcher).

**2. Lancer l'exemple** (aucune bibliothèque à installer) :
```
SOCIAX_URL=https://api.tondomaine.com BOT_TOKEN=3:AbC... node examples/exemple-bot.mjs
```

**3. API du bot** : `POST {serveur}/botapi/<méthode>`, en-tête `Authorization: Bearer <jeton>`, corps JSON.

| Méthode | Rôle |
|---|---|
| getMe | identité du bot |
| getUpdates {offset, timeout} | recevoir messages et appuis de boutons (attente longue jusqu'à 25 s) ; `offset` = dernier update_id + 1 confirme la réception |
| sendMessage {chat_id, text, reply_markup, reply_to_message_id} | envoyer ; `reply_markup` = `{inline_keyboard:[[{text, callback_data}|{text, url}]]}` |
| editMessageText {chat_id, message_id, text, reply_markup} | modifier un de ses messages |
| deleteMessage {chat_id, message_id} | supprimer un de ses messages |
| answerCallbackQuery {callback_query_id, text, show_alert} | répondre à un appui (message court affiché à l'utilisateur) |
| setMyCommands {commands} | liste des commandes proposées quand on tape `/` |
| setWebhook {url, secret_token} / deleteWebhook | recevoir les événements par appel HTTP au lieu de getUpdates |

**Règles** : en discussion privée le bot reçoit tout ; dans un groupe seulement les commandes (`/cmd` ou `/cmd@pseudo`), les réponses à ses messages et les mentions `@pseudo`. Les bots ne se parlent pas entre eux. Webhook : https public uniquement (jamais d'adresse interne), 3 essais, secret renvoyé dans l'en-tête `X-Sociax-Secret`. Limite : 30 messages/seconde par bot, 20 bots par personne.

**Pas encore pris en charge** : envoi de photos/fichiers par un bot, mode « inline » (@bot dans une autre discussion), claviers sous le champ de saisie.


## Nouveautés de la version 0.5

| Fonction | Où | À savoir |
|---|---|---|
| **Forums (sujets)** | `routes/forums.js` | Un groupe peut activer les sujets (propriétaire). Chaque message peut avoir un `topic_id`. |
| **Chats secrets** | `routes/secret.js`, site : `secret.js` | Chiffrement fait dans le navigateur (ECDH P-256 + AES-GCM). Le serveur ne stocke que du texte illisible. La clé reste sur l'appareil : si on l'efface, la conversation est perdue. Un chat secret n'existe que sur cet appareil (pas de synchronisation entre appareils). |
| **Appels de groupe et directs** | `routes/groupcalls.js`, site : `groupcalls.js` | Audio seulement. 8 personnes qui parlent au maximum, 50 auditeurs en direct. Connexion directe entre les participants (maillage) : au-delà, il faudra un serveur média (SFU). |
| **Premium** | `routes/premium.js` | S'achète en UX. Donne des fichiers plus gros (100 Mo contre 25 Mo) et les emojis personnalisés. Réglages dans la table `app_settings`. |
| **Achat d'UX en euros** | `routes/premium.js` | Le mécanisme est prêt (paiement enregistré, appel de confirmation signé, jamais crédité deux fois). Il manque seulement de brancher un vrai prestataire (CinetPay, Stripe, PayPal…) : voir ci-dessous. |
| **Emojis personnalisés, autocollants animés** | `routes/stickers.js` | Paquets de type « emojis personnalisés » (Premium) et formats animés : GIF/WebP animé ou vidéo WebM. Les animations Lottie (.tgs) ne sont pas prises en charge. |
| **Bots avancés** | `routes/bots.js` | Photos et fichiers (`sendMedia`), mode inline (`answerInlineQuery`), mini-applications (bouton `web_app`, données signées vérifiables avec `sha256(jeton)`). |
| **Administration** | `routes/admin.js` | Réservée aux comptes `is_staff` : chiffres, signalements, suspension, certification, UX offerts, cadeaux, journal. |
| **Divers** | | Statistiques d'un groupe/canal, export de ses données (`GET /me/export`). |

### Brancher un vrai prestataire de paiement

1. Crée la ligne du prestataire dans `payment_providers` (`code`, `enabled = true`).
2. Dans `routes/premium.js`, la fonction d'achat renvoie « pas encore branché » pour tout prestataire autre que `test` : c'est là qu'il faut créer la page de paiement chez le prestataire et enregistrer `provider_ref`.
3. Le prestataire doit appeler `POST /payments/webhook/<code>` avec un en-tête `X-Signature` = HMAC-SHA256 hexadécimal du corps, calculé avec le secret placé dans la variable d'environnement `PAYMENT_WEBHOOK_SECRET_<CODE>` (corps JSON : `{"id":"…","type":"payment.succeeded","provider_ref":"…"}`). Si le prestataire signe autrement, il faut adapter cette vérification : c'est un petit travail pour un développeur.

### Mini-applications : vérifier les données reçues

Le site ouvre l'adresse du bouton dans un cadre isolé et lui donne `init_data` (dans `#sociax_init_data=…` ou en réponse au message `{type:'sociax.ready'}`). Pour vérifier qu'elles viennent bien de SOCIAX : retirer `hash`, trier les autres champs par nom, les assembler en lignes `nom=valeur` séparées par un saut de ligne, puis comparer avec HMAC-SHA256 (clé = `sha256(jeton du bot)`).
