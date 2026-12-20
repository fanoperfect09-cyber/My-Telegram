# SOCIAX — site web (à héberger sur Vercel)

Le site est l'application SOCIAX dans le navigateur : connexion par SMS, discussions privées, groupes et canaux,
messages en direct, photos/vidéos/fichiers, messages vocaux, sondages et quiz, messages programmés, réactions, réponses,
transferts, autocollants et GIF, épinglage, recherche, dossiers, statuts (stories), appels audio/vidéo, portefeuille UX, confidentialité,
appareils connectés, thème clair/sombre. Il s'adapte au téléphone (une seule colonne) et à l'ordinateur (deux colonnes).

> Le site ne contient **aucune donnée** : il parle au serveur SOCIAX (dossier `server/`). Sans serveur en ligne, il ne peut rien afficher.

## 1. Mettre le serveur en ligne d'abord
Vercel n'héberge pas le serveur (il lui faut une connexion permanente et PostgreSQL). Utilise un petit serveur (VPS, Fly.io, Render, Railway…)
avec une base PostgreSQL, en suivant `server/LISEZ-MOI.md`. Tu obtiens une adresse du type `https://api.tondomaine.com`.
Sur ce serveur, mets dans le fichier `.env` : `CORS_ORIGINS=https://ton-site.vercel.app` (l'adresse du site, sans `/` à la fin).

## 2. Dire au site où est le serveur
Ouvre `public/config.js` et écris l'adresse du serveur :

    window.SOCIAX_CONFIG = { apiUrl: "https://api.tondomaine.com" };

(Ce fichier est lu à chaque ouverture : tu peux le changer sans recompiler.)

## 3. Publier sur Vercel
1. Mets le dossier `web/` sur GitHub (ou envoie-le avec `vercel` en ligne de commande).
2. Sur vercel.com : *Add New → Project*, choisis le dépôt, **Root Directory = `web`**. Vercel détecte Vite tout seul
   (commande `npm run build`, dossier `dist`, déjà indiqués dans `vercel.json`).
3. Déploie. Les liens d'invitation `https://ton-site/join/XXXX` fonctionnent grâce aux règles de `vercel.json`.

## Essayer chez soi
    cd web && npm install && npm run build
    cd ../server && npm install && node test/dev.mjs
Puis ouvre http://localhost:5173 : base de test en mémoire, le code SMS s'affiche à l'écran (mode démonstration, jamais en production).

## Ce qui reste à faire
Appels : en production il faut un serveur TURN (sinon certains réseaux mobiles bloquent l'appel) · HTTPS obligatoire pour micro/caméra ·
notifications quand le site est fermé (web push) non faites · bots, appels de groupe, discussions secrètes : pas encore ·
achat d'UX : en attente d'un prestataire de paiement.
