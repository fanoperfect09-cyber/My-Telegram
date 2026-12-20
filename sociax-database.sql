-- =====================================================================================================
--  SOCIAX : base de données du serveur (PostgreSQL 13 ou plus récent)
-- =====================================================================================================
--  À DONNER À L'IA QUI INSTALLE LE SERVEUR.
--
--  Installation (une seule fois, sur une base VIDE) :
--      psql -v ON_ERROR_STOP=1 -f sociax-database.sql "postgresql://UTILISATEUR@HOTE:5432/NOM_BASE"
--  Le fichier est une seule transaction : si une erreur survient, RIEN n'est créé (on corrige et on relance).
--  Test facultatif après installation : sociax-selftest.sql (il annule tout à la fin, il ne laisse aucune donnée).
--
--  Règles de conception (à respecter dans le code du serveur) :
--   1. Tout est dans le schéma « sociax » (pas dans « public ») : si la base est un jour exposée par une API
--      automatique (ex. Supabase/PostgREST), les tables ne sont pas publiées par erreur.
--   2. Le serveur de SOCIAX est le SEUL à parler à la base, avec un rôle limité (voir la fin du fichier).
--      Les téléphones n'ont jamais d'accès direct à la base.
--   3. Aucun secret en clair : jetons de connexion, codes SMS, mots de passe = uniquement leur empreinte (hash).
--      Les clés des prestataires de paiement vont dans le gestionnaire de secrets du serveur, JAMAIS dans ce fichier.
--   4. Les fichiers (photos, vidéos, vocaux…) sont dans un stockage d'objets (S3 compatible) : la base ne contient
--      que leurs informations (table « media »).
--   5. Argent : montants en CENTIMES d'euro (entiers), jamais de décimaux. Monnaie interne : les UX (entiers).
--      Tout mouvement d'UX passe par les fonctions ux_apply / ux_transfer (journal infalsifiable + solde sûr).
--   6. On ne supprime JAMAIS un utilisateur (DELETE) : on l'anonymise avec anonymize_user() (droit à l'effacement,
--      RGPD) pour garder un journal comptable cohérent.
--   7. Ce qui est éphémère (qui tape au clavier, qui est en ligne, signalisation des appels) ne va PAS en base :
--      le serveur le garde en mémoire (Redis ou équivalent) et le diffuse en temps réel (WebSocket).
--   8. Hors du périmètre de cette première version (phases suivantes) : discussions secrètes de bout en bout,
--      sujets de forum, discussions vocales de groupe, mini-applications, comptes professionnels.
-- =====================================================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS sociax;
SET LOCAL search_path TO sociax, public;

-- Recherche floue par nom (facultatif : si l'extension est indisponible chez l'hébergeur, on continue sans)
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm indisponible, recherche floue ignorée (%)', SQLERRM;
END $$;


-- =====================================================================================================
--  1. COMPTES, CONNEXION, APPAREILS
-- =====================================================================================================

CREATE TABLE users (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone_e164           text UNIQUE CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),     -- ex. +22890123456
  email                text CHECK (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  username             text CHECK (username ~ '^[A-Za-z][A-Za-z0-9_]{4,31}$'),       -- unicité gérée par username_registry
  first_name           text NOT NULL CHECK (char_length(first_name) BETWEEN 1 AND 64),
  last_name            text CHECK (char_length(last_name) <= 64),
  bio                  text CHECK (char_length(bio) <= 140),
  birthday_day         smallint CHECK (birthday_day BETWEEN 1 AND 31),
  birthday_month       smallint CHECK (birthday_month BETWEEN 1 AND 12),
  birthday_year        smallint CHECK (birthday_year BETWEEN 1900 AND 2100),         -- l'année est facultative
  avatar_media_id      uuid,                                                          -- FK ajoutée plus bas (table media)
  personal_channel_id  bigint,                                                        -- canal affiché sur le profil
  language_code        text NOT NULL DEFAULT 'fr',
  is_bot               boolean NOT NULL DEFAULT false,
  is_verified          boolean NOT NULL DEFAULT false,                                -- badge « officiel »
  is_staff             boolean NOT NULL DEFAULT false,                                -- équipe SOCIAX (modération, administration)
  premium_until        timestamptz,                                                   -- copie pratique : voir premium_subscriptions
  twofa_hash           text,                                                          -- « mot de passe cloud » (empreinte Argon2id)
  twofa_hint           text CHECK (char_length(twofa_hint) <= 64),
  created_at           timestamptz NOT NULL DEFAULT now(),
  last_seen_at         timestamptz,
  deleted_at           timestamptz,                                                   -- compte anonymisé (voir anonymize_user)
  banned_at            timestamptz,
  ban_reason           text,
  CHECK ((birthday_day IS NULL) = (birthday_month IS NULL)),
  CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL OR is_bot OR deleted_at IS NOT NULL)
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX users_avatar_idx ON users (avatar_media_id) WHERE avatar_media_id IS NOT NULL;
CREATE INDEX users_personal_channel_idx ON users (personal_channel_id) WHERE personal_channel_id IS NOT NULL;

-- Codes de connexion (SMS, e-mail…) : on ne garde que l'empreinte du code
CREATE TABLE auth_codes (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel       text NOT NULL CHECK (channel IN ('sms','email','call','app')),
  destination   text NOT NULL,                       -- numéro E.164 ou adresse e-mail
  code_hash     bytea NOT NULL,                      -- empreinte (HMAC-SHA256) du code, jamais le code
  attempts      smallint NOT NULL DEFAULT 0,         -- à bloquer au-delà de 5 essais
  expires_at    timestamptz NOT NULL,
  consumed_at   timestamptz,
  ip            inet,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_codes_destination_idx ON auth_codes (destination, created_at DESC);

-- Un appareil connecté = une session
CREATE TABLE sessions (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash      bytea NOT NULL UNIQUE,             -- SHA-256 du jeton : le jeton lui-même n'est jamais stocké
  device_name     text,
  platform        text NOT NULL DEFAULT 'other' CHECK (platform IN ('android','ios','web','desktop','other')),
  app_version     text,
  ip              inet,
  country_code    char(2),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_active_at  timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz,
  revoked_at      timestamptz
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;

-- Jetons de notification (Firebase / Apple / navigateur)
CREATE TABLE push_tokens (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id  bigint NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  provider    text NOT NULL CHECK (provider IN ('fcm','apns','webpush')),
  token       text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_tokens_session_idx ON push_tokens (session_id);

-- Connexion par code QR (un appareil déjà connecté valide le QR affiché par le nouvel appareil)
CREATE TABLE qr_login_tokens (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash           bytea NOT NULL UNIQUE,
  approved_by_user_id  bigint REFERENCES users(id) ON DELETE CASCADE,
  expires_at           timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX qr_login_tokens_user_idx ON qr_login_tokens (approved_by_user_id) WHERE approved_by_user_id IS NOT NULL;

-- Confidentialité (qui peut voir quoi)
CREATE TABLE user_privacy (
  user_id             bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_seen           text NOT NULL DEFAULT 'everyone' CHECK (last_seen IN ('everyone','contacts','nobody')),
  profile_photo       text NOT NULL DEFAULT 'everyone' CHECK (profile_photo IN ('everyone','contacts','nobody')),
  phone_number        text NOT NULL DEFAULT 'contacts' CHECK (phone_number IN ('everyone','contacts','nobody')),
  bio                 text NOT NULL DEFAULT 'everyone' CHECK (bio IN ('everyone','contacts','nobody')),
  birthday            text NOT NULL DEFAULT 'contacts' CHECK (birthday IN ('everyone','contacts','nobody')),
  calls               text NOT NULL DEFAULT 'everyone' CHECK (calls IN ('everyone','contacts','nobody')),
  group_invites       text NOT NULL DEFAULT 'everyone' CHECK (group_invites IN ('everyone','contacts','nobody')),
  forwarded_messages  text NOT NULL DEFAULT 'everyone' CHECK (forwarded_messages IN ('everyone','contacts','nobody')),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
-- Exceptions « toujours autoriser / toujours refuser » pour une personne
CREATE TABLE privacy_exceptions (
  user_id         bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  setting         text NOT NULL CHECK (setting IN ('last_seen','profile_photo','phone_number','bio','birthday','calls','group_invites','forwarded_messages')),
  target_user_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  allow           boolean NOT NULL,
  PRIMARY KEY (user_id, setting, target_user_id)
);
CREATE INDEX privacy_exceptions_target_idx ON privacy_exceptions (target_user_id);

-- Réglages synchronisés entre appareils (thème, notifications globales, économie de données…)
CREATE TABLE user_settings (
  user_id     bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contacts (
  owner_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  first_name   text,                                 -- nom donné par le propriétaire du carnet
  last_name    text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, contact_id),
  CHECK (owner_id <> contact_id)
);
CREATE INDEX contacts_contact_idx ON contacts (contact_id);

CREATE TABLE blocks (
  blocker_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX blocks_blocked_idx ON blocks (blocked_id);

-- Preuve que l'utilisateur a accepté les conditions (utile en cas de litige / RGPD)
CREATE TABLE legal_acceptances (
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document     text NOT NULL CHECK (document IN ('terms','privacy')),
  version      text NOT NULL,
  accepted_at  timestamptz NOT NULL DEFAULT now(),
  ip           inet,
  PRIMARY KEY (user_id, document, version)
);


-- =====================================================================================================
--  2. FICHIERS (informations seulement ; le contenu est dans le stockage d'objets)
-- =====================================================================================================

CREATE TABLE media (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  uploader_id   bigint REFERENCES users(id) ON DELETE SET NULL,
  kind          text NOT NULL CHECK (kind IN ('photo','video','round_video','audio','voice','document','sticker','gif','avatar')),
  mime_type     text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
  storage_key   text NOT NULL UNIQUE,                -- chemin dans le stockage d'objets
  sha256        bytea,                               -- permet de ne stocker qu'une fois un même fichier
  file_name     text,
  width         integer,
  height        integer,
  duration_ms   integer,
  thumb_key     text,                                -- miniature stockée à part
  thumb_inline  bytea CHECK (octet_length(thumb_inline) <= 2048),  -- mini-aperçu flou (≤ 2 Ko) envoyé avec le message : affichage instantané, presque pas de données
  waveform      bytea,                               -- forme d'onde des messages vocaux
  is_animated   boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz
);
CREATE INDEX media_uploader_idx ON media (uploader_id) WHERE uploader_id IS NOT NULL;
CREATE INDEX media_sha256_idx ON media (sha256) WHERE sha256 IS NOT NULL;

ALTER TABLE users ADD CONSTRAINT users_avatar_fk FOREIGN KEY (avatar_media_id) REFERENCES media(id) ON DELETE SET NULL;

-- Envois en plusieurs morceaux (reprise après coupure, morceaux en parallèle : vidéos lourdes, statuts)
CREATE TABLE uploads (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_name   text,
  mime_type   text,
  total_size  bigint NOT NULL CHECK (total_size > 0),
  part_size   integer NOT NULL CHECK (part_size > 0),
  state       text NOT NULL DEFAULT 'uploading' CHECK (state IN ('uploading','complete','aborted','expired')),
  media_id    uuid REFERENCES media(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL DEFAULT (now() + interval '2 days')
);
CREATE INDEX uploads_user_idx ON uploads (user_id, created_at DESC);
CREATE INDEX uploads_media_idx ON uploads (media_id) WHERE media_id IS NOT NULL;

CREATE TABLE upload_parts (
  upload_id   uuid NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  part_no     integer NOT NULL CHECK (part_no >= 0),
  size_bytes  integer NOT NULL CHECK (size_bytes > 0),
  etag        text,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (upload_id, part_no)
);


-- =====================================================================================================
--  3. DISCUSSIONS : privées, groupes, canaux
-- =====================================================================================================

CREATE TABLE chats (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type                   text NOT NULL CHECK (type IN ('private','group','channel')),
  title                  text CHECK (char_length(title) BETWEEN 1 AND 128),
  username               text CHECK (username ~ '^[A-Za-z][A-Za-z0-9_]{4,31}$'),     -- lien public t.me-like ; unicité : username_registry
  description            text CHECK (char_length(description) <= 255),
  photo_media_id         uuid REFERENCES media(id) ON DELETE SET NULL,
  owner_id               bigint REFERENCES users(id) ON DELETE SET NULL,
  linked_chat_id         bigint REFERENCES chats(id) ON DELETE SET NULL,            -- canal ↔ groupe de commentaires
  slow_mode_seconds      integer NOT NULL DEFAULT 0 CHECK (slow_mode_seconds >= 0),
  signatures             boolean NOT NULL DEFAULT false,                             -- canal : signer les publications
  noforwards             boolean NOT NULL DEFAULT false,                             -- contenu protégé (pas de transfert ni d'enregistrement)
  join_request_required  boolean NOT NULL DEFAULT false,
  history_hidden         boolean NOT NULL DEFAULT false,                             -- les nouveaux membres ne voient pas l'ancien historique
  available_reactions    jsonb,                                                      -- NULL = toutes ; sinon liste d'emojis autorisés
  default_permissions    jsonb NOT NULL DEFAULT '{"send_messages":true,"send_media":true,"send_polls":true,"embed_links":true,"invite_users":true,"pin_messages":false,"change_info":false}'::jsonb,
  auto_delete_seconds    integer CHECK (auto_delete_seconds > 0),                    -- messages éphémères par défaut
  members_count          integer NOT NULL DEFAULT 0,                                 -- tenu à jour par trigger
  last_message_id        bigint NOT NULL DEFAULT 0,                                  -- compteur : numéro du dernier message
  last_message_at        timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  deleted_at             timestamptz,
  CHECK (type = 'private' OR title IS NOT NULL),
  CHECK (type <> 'private' OR username IS NULL)
);
CREATE INDEX chats_owner_idx ON chats (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX chats_linked_idx ON chats (linked_chat_id) WHERE linked_chat_id IS NOT NULL;
CREATE INDEX chats_photo_idx ON chats (photo_media_id) WHERE photo_media_id IS NOT NULL;
CREATE INDEX chats_activity_idx ON chats (last_message_at DESC NULLS LAST);

ALTER TABLE users ADD CONSTRAINT users_personal_channel_fk FOREIGN KEY (personal_channel_id) REFERENCES chats(id) ON DELETE SET NULL;

-- Discussion privée : exactement une par paire de personnes (user_low = user_high : « Messages enregistrés »)
CREATE TABLE private_chats (
  chat_id    bigint PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  user_low   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_high  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  CHECK (user_low <= user_high),
  UNIQUE (user_low, user_high)
);
CREATE INDEX private_chats_high_idx ON private_chats (user_high);

-- Les @pseudos sont uniques sur tout SOCIAX, personnes, groupes et canaux confondus
CREATE TABLE username_registry (
  username_lower  text PRIMARY KEY,
  owner_kind      text NOT NULL CHECK (owner_kind IN ('user','chat')),
  owner_id        bigint NOT NULL,
  UNIQUE (owner_kind, owner_id)
);

-- Membres d'une discussion + état PERSONNEL de cette discussion (ce que Telegram appelle un « dialog »)
CREATE TABLE chat_members (
  chat_id               bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id               bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status                text NOT NULL DEFAULT 'member' CHECK (status IN ('owner','admin','member','restricted','left','banned')),
  joined_at             timestamptz NOT NULL DEFAULT now(),
  invited_by            bigint REFERENCES users(id) ON DELETE SET NULL,
  admin_title           text CHECK (char_length(admin_title) <= 16),
  admin_rights          jsonb,                       -- {"delete_messages":true,"ban_users":true,...}
  restricted_rights     jsonb,
  restricted_until      timestamptz,
  last_read_message_id  bigint NOT NULL DEFAULT 0,   -- tout ce qui est ≤ est lu
  last_event_seq        bigint NOT NULL DEFAULT 0,   -- dernier événement synchronisé (voir chat_events)
  archived              boolean NOT NULL DEFAULT false,
  pinned_at             timestamptz,                 -- épinglée en haut de la liste
  muted_until           timestamptz,                 -- 'infinity' = en sourdine pour toujours
  marked_unread         boolean NOT NULL DEFAULT false,
  draft_text            text,
  draft_reply_to_id     bigint,
  draft_updated_at      timestamptz,
  auto_delete_seconds   integer CHECK (auto_delete_seconds > 0),
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX chat_members_user_idx ON chat_members (user_id, archived, pinned_at DESC NULLS LAST)
  WHERE status IN ('owner','admin','member','restricted');
CREATE INDEX chat_members_invited_by_idx ON chat_members (invited_by) WHERE invited_by IS NOT NULL;

CREATE TABLE chat_invite_links (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id         bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  creator_id      bigint REFERENCES users(id) ON DELETE SET NULL,
  link_hash       text NOT NULL UNIQUE CHECK (char_length(link_hash) >= 16),   -- partie secrète aléatoire de l'adresse
  title           text,
  expires_at      timestamptz,
  usage_limit     integer CHECK (usage_limit > 0),
  usage_count     integer NOT NULL DEFAULT 0,
  request_needed  boolean NOT NULL DEFAULT false,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_invite_links_chat_idx ON chat_invite_links (chat_id);
CREATE INDEX chat_invite_links_creator_idx ON chat_invite_links (creator_id) WHERE creator_id IS NOT NULL;

CREATE TABLE chat_join_requests (
  chat_id      bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  via_link_id  bigint REFERENCES chat_invite_links(id) ON DELETE SET NULL,
  message      text,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  handled_by   bigint REFERENCES users(id) ON DELETE SET NULL,
  handled_at   timestamptz,
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX chat_join_requests_user_idx ON chat_join_requests (user_id);
CREATE INDEX chat_join_requests_link_idx ON chat_join_requests (via_link_id) WHERE via_link_id IS NOT NULL;
CREATE INDEX chat_join_requests_handler_idx ON chat_join_requests (handled_by) WHERE handled_by IS NOT NULL;

-- Journal des changements d'une discussion (modification, suppression, réaction, épinglage, lecture…).
-- Sert au rattrapage après une coupure : le téléphone demande « tout ce qui a changé depuis seq = N ».
-- À purger au-delà de 30 jours (le téléphone refait alors une synchronisation complète de la discussion).
CREATE TABLE chat_events (
  seq         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id     bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('new_message','edit_message','delete_messages','reaction','pin','unpin','read','member_joined','member_left','chat_updated','poll_update')),
  message_ids bigint[],
  actor_id    bigint,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_events_chat_seq_idx ON chat_events (chat_id, seq);
CREATE INDEX chat_events_created_idx ON chat_events (created_at);


-- =====================================================================================================
--  4. MESSAGES
-- =====================================================================================================

CREATE TABLE messages (
  chat_id            bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  id                 bigint NOT NULL,                     -- numéro DANS la discussion (1, 2, 3…) donné par le trigger ; ne revient jamais en arrière
  sender_id          bigint REFERENCES users(id) ON DELETE SET NULL,   -- NULL : publication anonyme d'un canal
  sent_at            timestamptz NOT NULL DEFAULT now(),
  edited_at          timestamptz,
  text               text CHECK (char_length(text) <= 4096),
  entities           jsonb,                               -- mise en forme : [{"type":"bold","offset":0,"length":5},{"type":"mention","user_id":12}]
  kind               text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','photo','video','round_video','audio','voice','document','sticker','gif','contact','location','venue','poll','dice','gift','paid_media','service')),
  media_id           uuid REFERENCES media(id) ON DELETE SET NULL,
  media_spoiler      boolean NOT NULL DEFAULT false,
  payload            jsonb,                               -- contact, position, lieu, dé, cadeau, prix d'un média payant, action de service
  group_id           bigint,                              -- album : même valeur pour les médias envoyés ensemble
  reply_to_id        bigint,                              -- références « douces » (sans clé étrangère) : le message cité peut avoir été supprimé
  reply_to_chat_id   bigint,                              -- renseigné seulement si la citation vient d'une autre discussion
  thread_root_id     bigint,                              -- commentaires d'un canal / fil de discussion
  fwd_from_user_id   bigint,
  fwd_from_chat_id   bigint,
  fwd_from_message_id bigint,
  fwd_from_name      text,                                -- nom affiché si l'auteur d'origine cache son identité
  fwd_from_date      timestamptz,
  via_bot_id         bigint,
  post_author        text,                                -- signature d'une publication de canal
  silent             boolean NOT NULL DEFAULT false,
  noforwards         boolean NOT NULL DEFAULT false,
  expires_at         timestamptz,                         -- message éphémère
  views              integer NOT NULL DEFAULT 0,
  forwards           integer NOT NULL DEFAULT 0,
  replies            integer NOT NULL DEFAULT 0,
  deleted_at         timestamptz,                         -- supprimé pour tout le monde : le serveur vide aussi text, payload et media_id
  text_search        tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(text, ''))) STORED,
  PRIMARY KEY (chat_id, id),
  CHECK (kind <> 'text' OR char_length(text) > 0),
  CHECK (kind NOT IN ('photo','video','round_video','audio','voice','document','sticker','gif') OR media_id IS NOT NULL OR deleted_at IS NOT NULL)
);
CREATE INDEX messages_chat_sent_idx ON messages (chat_id, sent_at DESC);
CREATE INDEX messages_sender_idx ON messages (sender_id, sent_at DESC) WHERE sender_id IS NOT NULL;
CREATE INDEX messages_media_idx ON messages (media_id) WHERE media_id IS NOT NULL;
-- onglets « Photos / Vidéos / Fichiers / Vocaux » d'un profil : un seul balayage d'index
CREATE INDEX messages_shared_media_idx ON messages (chat_id, kind, id DESC)
  WHERE kind IN ('photo','video','round_video','audio','voice','document','gif') AND deleted_at IS NULL;
CREATE INDEX messages_album_idx ON messages (chat_id, group_id) WHERE group_id IS NOT NULL;
CREATE INDEX messages_thread_idx ON messages (chat_id, thread_root_id, id) WHERE thread_root_id IS NOT NULL;
CREATE INDEX messages_expiring_idx ON messages (expires_at) WHERE expires_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX messages_fts_idx ON messages USING gin (text_search);

-- « Supprimer pour moi » : le message reste pour les autres
CREATE TABLE message_hidden (
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id     bigint NOT NULL,
  message_id  bigint NOT NULL,
  hidden_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES messages (chat_id, id) ON DELETE CASCADE
);
CREATE INDEX message_hidden_message_idx ON message_hidden (chat_id, message_id);

CREATE TABLE pinned_messages (
  chat_id     bigint NOT NULL,
  message_id  bigint NOT NULL,
  pinned_by   bigint REFERENCES users(id) ON DELETE SET NULL,
  pinned_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES messages (chat_id, id) ON DELETE CASCADE
);
CREATE INDEX pinned_messages_by_idx ON pinned_messages (pinned_by) WHERE pinned_by IS NOT NULL;

CREATE TABLE message_reactions (
  chat_id     bigint NOT NULL,
  message_id  bigint NOT NULL,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reaction    text NOT NULL CHECK (char_length(reaction) BETWEEN 1 AND 64),   -- un emoji, ou 'custom:<id>'
  is_big      boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, message_id, user_id, reaction),
  FOREIGN KEY (chat_id, message_id) REFERENCES messages (chat_id, id) ON DELETE CASCADE
);
CREATE INDEX message_reactions_user_idx ON message_reactions (user_id, created_at DESC);

-- @mentions non lues (le petit « @ » sur la discussion)
CREATE TABLE unread_mentions (
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id     bigint NOT NULL,
  message_id  bigint NOT NULL,
  PRIMARY KEY (user_id, chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES messages (chat_id, id) ON DELETE CASCADE
);
CREATE INDEX unread_mentions_message_idx ON unread_mentions (chat_id, message_id);

CREATE TABLE polls (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id           bigint NOT NULL,
  message_id        bigint NOT NULL,
  question          text NOT NULL CHECK (char_length(question) <= 300),
  options           jsonb NOT NULL,                       -- [{"text":"Oui"},{"text":"Non"}] : 2 à 10 choix
  allows_multiple   boolean NOT NULL DEFAULT false,
  is_quiz           boolean NOT NULL DEFAULT false,
  correct_option    smallint,
  explanation       text,
  is_anonymous      boolean NOT NULL DEFAULT true,
  closes_at         timestamptz,
  closed_at         timestamptz,
  UNIQUE (chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES messages (chat_id, id) ON DELETE CASCADE,
  CHECK (CASE WHEN jsonb_typeof(options) = 'array' THEN jsonb_array_length(options) BETWEEN 2 AND 10 ELSE false END)
);
CREATE TABLE poll_votes (
  poll_id     bigint NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option_idx  smallint NOT NULL CHECK (option_idx >= 0),
  voted_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (poll_id, user_id, option_idx)
);
CREATE INDEX poll_votes_user_idx ON poll_votes (user_id);

CREATE TABLE scheduled_messages (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id          bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  sender_id        bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  send_at          timestamptz NOT NULL,
  draft            jsonb NOT NULL,                        -- les champs du futur message (text, kind, media_id…)
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','cancelled','failed')),
  sent_message_id  bigint,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_messages_due_idx ON scheduled_messages (send_at) WHERE status = 'pending';
CREATE INDEX scheduled_messages_chat_idx ON scheduled_messages (chat_id);
CREATE INDEX scheduled_messages_sender_idx ON scheduled_messages (sender_id);


-- =====================================================================================================
--  5. AUTOCOLLANTS, EMOJIS PERSONNALISÉS, GIF
-- =====================================================================================================

CREATE TABLE sticker_sets (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  short_name  text NOT NULL UNIQUE CHECK (short_name ~ '^[A-Za-z0-9_]{1,64}$'),
  title       text NOT NULL,
  kind        text NOT NULL DEFAULT 'sticker' CHECK (kind IN ('sticker','custom_emoji')),
  format      text NOT NULL DEFAULT 'static' CHECK (format IN ('static','animated','video')),
  owner_id    bigint REFERENCES users(id) ON DELETE SET NULL,
  is_official boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sticker_sets_owner_idx ON sticker_sets (owner_id) WHERE owner_id IS NOT NULL;
CREATE TABLE stickers (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  set_id    bigint NOT NULL REFERENCES sticker_sets(id) ON DELETE CASCADE,
  media_id  uuid NOT NULL REFERENCES media(id),
  emoji     text,
  position  smallint NOT NULL DEFAULT 0
);
CREATE INDEX stickers_set_idx ON stickers (set_id, position);
CREATE INDEX stickers_media_idx ON stickers (media_id);
CREATE TABLE user_sticker_sets (
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  set_id        bigint NOT NULL REFERENCES sticker_sets(id) ON DELETE CASCADE,
  position      integer NOT NULL DEFAULT 0,
  archived      boolean NOT NULL DEFAULT false,
  installed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, set_id)
);
CREATE INDEX user_sticker_sets_set_idx ON user_sticker_sets (set_id);
CREATE TABLE saved_gifs (
  user_id   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_id  uuid NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  saved_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, media_id)
);
CREATE INDEX saved_gifs_media_idx ON saved_gifs (media_id);
CREATE INDEX messages_sender_stickers_idx ON messages (sender_id, sent_at DESC) WHERE kind = 'sticker';   -- « mes autocollants récents »


-- =====================================================================================================
--  6. STATUTS (« stories »)
-- =====================================================================================================

CREATE TABLE stories (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_user_id     bigint REFERENCES users(id) ON DELETE CASCADE,
  owner_chat_id     bigint REFERENCES chats(id) ON DELETE CASCADE,          -- statut publié au nom d'un canal
  media_id          uuid NOT NULL REFERENCES media(id),
  caption           text CHECK (char_length(caption) <= 2048),
  entities          jsonb,
  audience          text NOT NULL DEFAULT 'contacts' CHECK (audience IN ('everyone','contacts','close_friends','selected')),
  pinned            boolean NOT NULL DEFAULT false,                          -- gardé sur le profil après expiration
  noforwards        boolean NOT NULL DEFAULT false,
  processing_state  text NOT NULL DEFAULT 'published' CHECK (processing_state IN ('processing','published','failed')),
  posted_at         timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,                                    -- 6, 12, 24 ou 48 h après la publication
  deleted_at        timestamptz,
  views_count       integer NOT NULL DEFAULT 0,
  CHECK ((owner_user_id IS NOT NULL) <> (owner_chat_id IS NOT NULL)),
  CHECK (expires_at > posted_at)
);
CREATE INDEX stories_user_idx ON stories (owner_user_id, posted_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX stories_chat_idx ON stories (owner_chat_id, posted_at DESC) WHERE owner_chat_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX stories_expiry_idx ON stories (expires_at) WHERE deleted_at IS NULL;
CREATE INDEX stories_media_idx ON stories (media_id);

CREATE TABLE story_views (
  story_id   bigint NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  viewer_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at  timestamptz NOT NULL DEFAULT now(),
  reaction   text,
  PRIMARY KEY (story_id, viewer_id)
);
CREATE INDEX story_views_viewer_idx ON story_views (viewer_id, viewed_at DESC);

CREATE TABLE story_audience_users (            -- audience « selected » : liste des personnes autorisées
  story_id  bigint NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  user_id   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (story_id, user_id)
);
CREATE INDEX story_audience_users_user_idx ON story_audience_users (user_id);

CREATE TABLE close_friends (
  owner_id   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (owner_id, friend_id),
  CHECK (owner_id <> friend_id)
);
CREATE INDEX close_friends_friend_idx ON close_friends (friend_id);


-- =====================================================================================================
--  7. DOSSIERS DE DISCUSSIONS
-- =====================================================================================================

CREATE TABLE chat_folders (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id           bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title              text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 12),
  emoticon           text,
  position           smallint NOT NULL DEFAULT 0,
  include_contacts      boolean NOT NULL DEFAULT false,
  include_non_contacts  boolean NOT NULL DEFAULT false,
  include_groups        boolean NOT NULL DEFAULT false,
  include_channels      boolean NOT NULL DEFAULT false,
  include_bots          boolean NOT NULL DEFAULT false,
  exclude_muted         boolean NOT NULL DEFAULT false,
  exclude_read          boolean NOT NULL DEFAULT false,
  exclude_archived      boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_folders_owner_idx ON chat_folders (owner_id, position);
CREATE TABLE chat_folder_items (
  folder_id  bigint NOT NULL REFERENCES chat_folders(id) ON DELETE CASCADE,
  chat_id    bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  rule       text NOT NULL CHECK (rule IN ('include','exclude')),
  pinned_at  timestamptz,                                   -- épinglée en haut de CE dossier
  PRIMARY KEY (folder_id, chat_id)
);
CREATE INDEX chat_folder_items_chat_idx ON chat_folder_items (chat_id);


-- =====================================================================================================
--  8. APPELS (journal ; la signalisation en direct passe par WebSocket, pas par la base)
-- =====================================================================================================

CREATE TABLE calls (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  caller_id        bigint NOT NULL REFERENCES users(id),
  callee_id        bigint NOT NULL REFERENCES users(id),
  is_video         boolean NOT NULL DEFAULT false,
  state            text NOT NULL DEFAULT 'ringing' CHECK (state IN ('ringing','accepted','ended','missed','declined','busy','failed')),
  end_reason       text CHECK (end_reason IN ('hangup','missed','busy','disconnect','declined','failed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  received_at      timestamptz,                             -- l'appareil de l'appelé a reçu l'appel
  accepted_at      timestamptz,
  ended_at         timestamptz,
  duration_seconds integer GENERATED ALWAYS AS (
    CASE WHEN accepted_at IS NOT NULL AND ended_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (ended_at - accepted_at))::integer) END
  ) STORED,
  protocol_version text,                                    -- version du moteur média négociée
  diagnostics      jsonb,                                   -- journaux techniques envoyés par les deux téléphones à la fin d'un appel raté
  CHECK (caller_id <> callee_id)
);
CREATE INDEX calls_caller_idx ON calls (caller_id, created_at DESC);
CREATE INDEX calls_callee_idx ON calls (callee_id, created_at DESC);


-- =====================================================================================================
--  9. UX (monnaie interne), PAIEMENTS EN EUROS, CADEAUX, PREMIUM
-- =====================================================================================================
--  Principe : l'utilisateur paie en EUROS un prestataire de paiement ; SOCIAX crédite des UX.
--  SOCIAX ne garde jamais l'argent des utilisateurs sur ses propres comptes : c'est le prestataire qui le détient.
--  Les prestataires se branchent plus tard : il suffit d'ajouter une ligne dans payment_providers et d'écrire
--  l'adaptateur côté serveur. Les retraits en euros (payout_requests) ne s'activent qu'avec un prestataire agréé.

CREATE TABLE app_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  description text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payment_providers (
  code            text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]+$'),
  display_name    text NOT NULL,
  enabled         boolean NOT NULL DEFAULT false,
  supports_payout boolean NOT NULL DEFAULT false,
  public_config   jsonb NOT NULL DEFAULT '{}'::jsonb,       -- réglages NON secrets uniquement
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ux_packages (                                  -- catalogue d'achat d'UX
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  label       text NOT NULL,
  ux_amount   integer NOT NULL CHECK (ux_amount > 0),
  bonus_ux    integer NOT NULL DEFAULT 0 CHECK (bonus_ux >= 0),
  price_cents integer NOT NULL CHECK (price_cents > 0),
  currency    char(3) NOT NULL DEFAULT 'EUR' CHECK (currency = 'EUR'),
  is_active   boolean NOT NULL DEFAULT true,
  position    smallint NOT NULL DEFAULT 0
);

CREATE TABLE payments (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users(id),
  provider_code    text NOT NULL REFERENCES payment_providers(code),
  provider_ref     text,                                    -- identifiant chez le prestataire
  purpose          text NOT NULL CHECK (purpose IN ('ux_purchase','premium','ad_campaign')),
  package_id       bigint REFERENCES ux_packages(id),
  amount_cents     integer NOT NULL CHECK (amount_cents > 0),
  tax_cents        integer NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),   -- dont TVA
  currency         char(3) NOT NULL DEFAULT 'EUR' CHECK (currency = 'EUR'),
  country_code     char(2),                                 -- pays du client (TVA)
  ux_amount        integer NOT NULL DEFAULT 0 CHECK (ux_amount >= 0),   -- UX à créditer si le paiement réussit
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed','refunded','disputed','cancelled')),
  idempotency_key  text NOT NULL UNIQUE,
  invoice_number   text UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  refunded_at      timestamptz,
  UNIQUE (provider_code, provider_ref)
);
CREATE INDEX payments_user_idx ON payments (user_id, created_at DESC);
CREATE INDEX payments_package_idx ON payments (package_id) WHERE package_id IS NOT NULL;
CREATE INDEX payments_status_idx ON payments (status) WHERE status IN ('pending','disputed');

-- Notifications reçues des prestataires (une seule fois chacune : event_id unique)
CREATE TABLE payment_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider_code text NOT NULL REFERENCES payment_providers(code),
  event_id      text NOT NULL,
  event_type    text,
  payload       jsonb NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  error         text,
  UNIQUE (provider_code, event_id)
);

CREATE TABLE wallets (
  user_id     bigint PRIMARY KEY REFERENCES users(id),
  ux_balance  bigint NOT NULL DEFAULT 0 CHECK (ux_balance >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Journal des UX : on n'efface et ne modifie JAMAIS une ligne (trigger plus bas). Une erreur se corrige par une ligne inverse.
CREATE TABLE ux_transactions (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users(id),
  amount           bigint NOT NULL CHECK (amount <> 0),       -- positif : crédit ; négatif : débit
  balance_after    bigint NOT NULL CHECK (balance_after >= 0),
  kind             text NOT NULL CHECK (kind IN ('purchase','bonus','gift_sent','gift_received','gift_converted','tip_sent','tip_received','paid_media','subscription','refund','payout','ad_spend','adjustment')),
  counterparty_id  bigint REFERENCES users(id),
  chat_id          bigint,
  message_id       bigint,
  payment_id       bigint REFERENCES payments(id),
  idempotency_key  text,
  note             text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX ux_transactions_user_idx ON ux_transactions (user_id, id DESC);
CREATE INDEX ux_transactions_counterparty_idx ON ux_transactions (counterparty_id) WHERE counterparty_id IS NOT NULL;
CREATE INDEX ux_transactions_payment_idx ON ux_transactions (payment_id) WHERE payment_id IS NOT NULL;

CREATE TABLE gift_catalog (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name            text NOT NULL,
  media_id        uuid REFERENCES media(id) ON DELETE SET NULL,
  price_ux        integer NOT NULL CHECK (price_ux > 0),
  convert_ux      integer NOT NULL DEFAULT 0 CHECK (convert_ux >= 0),    -- UX rendus si le destinataire « convertit » le cadeau
  is_limited      boolean NOT NULL DEFAULT false,
  total_supply    integer CHECK (total_supply > 0),
  remaining       integer CHECK (remaining >= 0),
  is_active       boolean NOT NULL DEFAULT true,
  available_from  timestamptz,
  available_until timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gift_catalog_media_idx ON gift_catalog (media_id) WHERE media_id IS NOT NULL;

CREATE TABLE user_gifts (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  gift_id         bigint NOT NULL REFERENCES gift_catalog(id),
  from_user_id    bigint REFERENCES users(id),
  to_user_id      bigint NOT NULL REFERENCES users(id),
  price_ux        integer NOT NULL CHECK (price_ux > 0),
  message         text CHECK (char_length(message) <= 255),
  is_anonymous    boolean NOT NULL DEFAULT false,
  show_on_profile boolean NOT NULL DEFAULT true,
  pinned_at       timestamptz,
  converted_at    timestamptz,
  sent_at         timestamptz NOT NULL DEFAULT now(),
  chat_id         bigint,
  message_id      bigint
);
CREATE INDEX user_gifts_to_idx ON user_gifts (to_user_id, sent_at DESC);
CREATE INDEX user_gifts_from_idx ON user_gifts (from_user_id) WHERE from_user_id IS NOT NULL;
CREATE INDEX user_gifts_gift_idx ON user_gifts (gift_id);

CREATE TABLE premium_subscriptions (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users(id),
  payment_id  bigint REFERENCES payments(id),
  plan        text NOT NULL CHECK (plan IN ('1m','3m','6m','12m')),
  started_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  auto_renew  boolean NOT NULL DEFAULT false,
  cancelled_at timestamptz
);
CREATE INDEX premium_subscriptions_user_idx ON premium_subscriptions (user_id, expires_at DESC);
CREATE INDEX premium_subscriptions_payment_idx ON premium_subscriptions (payment_id) WHERE payment_id IS NOT NULL;

CREATE TABLE channel_subscriptions (                         -- canaux payants, en UX
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users(id),
  chat_id          bigint NOT NULL REFERENCES chats(id),
  price_ux         integer NOT NULL CHECK (price_ux > 0),
  period_days      integer NOT NULL DEFAULT 30 CHECK (period_days > 0),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','expired')),
  started_at       timestamptz NOT NULL DEFAULT now(),
  next_renewal_at  timestamptz NOT NULL,
  cancelled_at     timestamptz,
  UNIQUE (user_id, chat_id)
);
CREATE INDEX channel_subscriptions_chat_idx ON channel_subscriptions (chat_id);
CREATE INDEX channel_subscriptions_renewal_idx ON channel_subscriptions (next_renewal_at) WHERE status = 'active';

CREATE TABLE paid_media_unlocks (                            -- média payant déjà débloqué par quelqu'un
  user_id      bigint NOT NULL REFERENCES users(id),
  chat_id      bigint NOT NULL,
  message_id   bigint NOT NULL,
  price_ux     integer NOT NULL CHECK (price_ux > 0),
  unlocked_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES messages (chat_id, id) ON DELETE CASCADE
);
CREATE INDEX paid_media_unlocks_message_idx ON paid_media_unlocks (chat_id, message_id);

CREATE TABLE payout_requests (                               -- retraits en euros (à n'activer qu'avec un prestataire agréé)
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id        bigint NOT NULL REFERENCES users(id),
  ux_amount      integer NOT NULL CHECK (ux_amount > 0),
  amount_cents   integer NOT NULL CHECK (amount_cents > 0),
  currency       char(3) NOT NULL DEFAULT 'EUR' CHECK (currency = 'EUR'),
  provider_code  text REFERENCES payment_providers(code),
  provider_ref   text,
  status         text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','paid','rejected')),
  reject_reason  text,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  processed_at   timestamptz
);
CREATE INDEX payout_requests_user_idx ON payout_requests (user_id, requested_at DESC);
CREATE INDEX payout_requests_provider_idx ON payout_requests (provider_code) WHERE provider_code IS NOT NULL;


-- =====================================================================================================
--  10. PUBLICITÉ (promotion de canaux), ROBOTS, SIGNALEMENTS, JOURNAL, RGPD
-- =====================================================================================================

CREATE TABLE ad_campaigns (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  advertiser_id  bigint NOT NULL REFERENCES users(id),
  chat_id        bigint REFERENCES chats(id),               -- canal promu (facultatif)
  title          text NOT NULL,
  body           text,
  url            text,
  media_id       uuid REFERENCES media(id) ON DELETE SET NULL,
  budget_cents   integer NOT NULL CHECK (budget_cents >= 0),
  spent_cents    integer NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_review','active','paused','ended','rejected')),
  starts_at      timestamptz,
  ends_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_campaigns_advertiser_idx ON ad_campaigns (advertiser_id);
CREATE INDEX ad_campaigns_chat_idx ON ad_campaigns (chat_id) WHERE chat_id IS NOT NULL;
CREATE INDEX ad_campaigns_media_idx ON ad_campaigns (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX ad_campaigns_active_idx ON ad_campaigns (status, starts_at, ends_at) WHERE status = 'active';
CREATE TABLE ad_stats_daily (
  campaign_id  bigint NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  day          date NOT NULL,
  impressions  integer NOT NULL DEFAULT 0,
  clicks       integer NOT NULL DEFAULT 0,
  PRIMARY KEY (campaign_id, day)
);

CREATE TABLE bots (
  user_id          bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  owner_id         bigint NOT NULL REFERENCES users(id),
  token_hash       bytea NOT NULL UNIQUE,                   -- empreinte du jeton du robot
  description      text,
  commands         jsonb NOT NULL DEFAULT '[]'::jsonb,
  webhook_url      text,
  webhook_secret   text,                                    -- renvoyé dans l'en-tête X-Sociax-Secret à chaque appel du webhook
  inline_enabled   boolean NOT NULL DEFAULT false,
  can_join_groups  boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bots_owner_idx ON bots (owner_id);

-- File d'attente des événements destinés à un robot qui n'a pas de webhook (il vient les chercher avec getUpdates)
CREATE TABLE bot_updates (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bot_id      bigint NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  payload     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bot_updates_bot_idx ON bot_updates (bot_id, id);

-- Appui sur un bouton d'un message de robot : le robot répond avec answerCallbackQuery
CREATE TABLE bot_callback_queries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_id      bigint NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id     bigint NOT NULL,
  message_id  bigint NOT NULL,
  data        text NOT NULL,
  answered    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bot_callback_queries_bot_idx ON bot_callback_queries (bot_id, created_at);
CREATE INDEX bot_callback_queries_user_idx ON bot_callback_queries (user_id);

-- ---------- Robots (version 0.5) : mode « inline » (@robot texte dans n'importe quelle discussion) ----------
CREATE TABLE bot_inline_queries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_id      bigint NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  query       text NOT NULL,
  results     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bot_inline_queries_bot_idx ON bot_inline_queries (bot_id, created_at);
CREATE INDEX bot_inline_queries_user_idx ON bot_inline_queries (user_id);

-- ---------- Forums : groupes avec des sujets ----------
ALTER TABLE chats ADD COLUMN is_forum boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN topic_id bigint;              -- NULL = sujet « Général »
CREATE TABLE chat_topics (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id         bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  title           text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 64),
  icon_emoji      text,
  is_closed       boolean NOT NULL DEFAULT false,
  created_by      bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz
);
CREATE INDEX chat_topics_chat_idx ON chat_topics (chat_id, id);
CREATE INDEX chat_topics_creator_idx ON chat_topics (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX messages_topic_idx ON messages (chat_id, topic_id, id DESC) WHERE topic_id IS NOT NULL;

-- ---------- Chats secrets (chiffrés de bout en bout : le serveur ne voit que du texte illisible) ----------
CREATE TABLE secret_chats (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  initiator_id   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_id        bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  initiator_pub  text NOT NULL,                      -- clé PUBLIQUE de l'initiateur (la clé privée ne quitte jamais son appareil)
  peer_pub       text,                               -- clé publique de l'autre personne, renseignée à l'acceptation
  state          text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','active','closed')),
  ttl_seconds    integer CHECK (ttl_seconds > 0),    -- destruction automatique des messages après lecture
  created_at     timestamptz NOT NULL DEFAULT now(),
  accepted_at    timestamptz,
  closed_at      timestamptz,
  CHECK (initiator_id <> peer_id)
);
CREATE INDEX secret_chats_initiator_idx ON secret_chats (initiator_id);
CREATE INDEX secret_chats_peer_idx ON secret_chats (peer_id);
CREATE TABLE secret_messages (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  secret_chat_id  bigint NOT NULL REFERENCES secret_chats(id) ON DELETE CASCADE,
  sender_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ciphertext      text NOT NULL CHECK (char_length(ciphertext) <= 200000),   -- message chiffré : illisible pour le serveur
  iv              text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  read_at         timestamptz,
  expires_at      timestamptz
);
CREATE INDEX secret_messages_chat_idx ON secret_messages (secret_chat_id, id);
CREATE INDEX secret_messages_sender_idx ON secret_messages (sender_id);
CREATE INDEX secret_messages_expiry_idx ON secret_messages (expires_at) WHERE expires_at IS NOT NULL;

-- ---------- Appels de groupe et directs ----------
CREATE TABLE group_calls (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id     bigint NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  started_by  bigint REFERENCES users(id) ON DELETE SET NULL,
  title       text,
  is_live     boolean NOT NULL DEFAULT false,        -- direct : seuls les orateurs parlent, les autres écoutent
  with_video  boolean NOT NULL DEFAULT false,
  started_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz
);
CREATE UNIQUE INDEX group_calls_one_active_idx ON group_calls (chat_id) WHERE ended_at IS NULL;
CREATE INDEX group_calls_starter_idx ON group_calls (started_by) WHERE started_by IS NOT NULL;
CREATE TABLE group_call_participants (
  call_id      bigint NOT NULL REFERENCES group_calls(id) ON DELETE CASCADE,
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at    timestamptz NOT NULL DEFAULT now(),
  left_at      timestamptz,
  is_muted     boolean NOT NULL DEFAULT false,
  can_speak    boolean NOT NULL DEFAULT true,
  hand_raised  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (call_id, user_id)
);
CREATE INDEX group_call_participants_user_idx ON group_call_participants (user_id);

-- ---------- Réglages Premium et limites (modifiables sans toucher au code) ----------
INSERT INTO app_settings (key, value, description) VALUES
  ('premium_prices_ux', '{"1m":500,"3m":1350,"6m":2400,"12m":4200}', 'Prix de Premium en UX selon la durée'),
  ('limits_free',       '{"upload_mb":25}', 'Limites des comptes gratuits'),
  ('limits_premium',    '{"upload_mb":100}', 'Limites des comptes Premium')
ON CONFLICT (key) DO NOTHING;

-- Fournisseur de paiement de TEST (désactivé par défaut ; ne sert qu'à essayer l'achat d'UX sans vrai argent)
INSERT INTO payment_providers (code, display_name, enabled) VALUES ('test', 'Paiement de test', false) ON CONFLICT (code) DO NOTHING;



CREATE TABLE reports (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reporter_id        bigint NOT NULL REFERENCES users(id),
  target_user_id     bigint REFERENCES users(id),
  target_chat_id     bigint REFERENCES chats(id),
  target_message_id  bigint,
  reason             text NOT NULL CHECK (reason IN ('spam','violence','pornography','child_abuse','copyright','illegal','other')),
  details            text,
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewing','actioned','dismissed')),
  handled_by         bigint REFERENCES users(id),
  handled_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (target_user_id IS NOT NULL OR target_chat_id IS NOT NULL)
);
CREATE INDEX reports_status_idx ON reports (status, created_at) WHERE status IN ('open','reviewing');
CREATE INDEX reports_reporter_idx ON reports (reporter_id);
CREATE INDEX reports_target_user_idx ON reports (target_user_id) WHERE target_user_id IS NOT NULL;
CREATE INDEX reports_target_chat_idx ON reports (target_chat_id) WHERE target_chat_id IS NOT NULL;
CREATE INDEX reports_handler_idx ON reports (handled_by) WHERE handled_by IS NOT NULL;

CREATE TABLE audit_log (                                     -- actions sensibles de l'équipe (blocage, remboursement…)
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id     bigint REFERENCES users(id),
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  details      jsonb,
  ip           inet,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_id, created_at DESC) WHERE actor_id IS NOT NULL;
CREATE INDEX audit_log_created_idx ON audit_log (created_at DESC);

CREATE TABLE data_requests (                                 -- RGPD : « télécharger mes données » / « supprimer mon compte »
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users(id),
  kind          text NOT NULL CHECK (kind IN ('export','delete')),
  status        text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','processing','done','rejected')),
  file_media_id uuid REFERENCES media(id) ON DELETE SET NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);
CREATE INDEX data_requests_user_idx ON data_requests (user_id);
CREATE INDEX data_requests_media_idx ON data_requests (file_media_id) WHERE file_media_id IS NOT NULL;


-- =====================================================================================================
--  11. FONCTIONS ET TRIGGERS (la base garantit elle-même les règles importantes)
-- =====================================================================================================

-- 11.1  Numéro de message dans la discussion + date de dernière activité + événement de synchronisation
CREATE FUNCTION trg_messages_assign_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE chats
     SET last_message_id = last_message_id + 1,
         last_message_at = GREATEST(COALESCE(last_message_at, '-infinity'::timestamptz), NEW.sent_at)
   WHERE chats.id = NEW.chat_id
  RETURNING last_message_id INTO NEW.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'discussion % introuvable', NEW.chat_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_assign_id BEFORE INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION trg_messages_assign_id();

CREATE FUNCTION trg_messages_new_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO chat_events (chat_id, type, message_ids, actor_id) VALUES (NEW.chat_id, 'new_message', ARRAY[NEW.id], NEW.sender_id);
  RETURN NULL;
END $$;
CREATE TRIGGER messages_new_event AFTER INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION trg_messages_new_event();

-- 11.2  Prévenir le serveur en temps réel : LISTEN sociax_chat_events (le serveur lit ensuite chat_events depuis seq)
CREATE FUNCTION trg_chat_events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('sociax_chat_events', json_build_object('chat_id', NEW.chat_id, 'seq', NEW.seq)::text);
  RETURN NULL;
END $$;
CREATE TRIGGER chat_events_notify AFTER INSERT ON chat_events
  FOR EACH ROW EXECUTE FUNCTION trg_chat_events_notify();

-- 11.3  Nombre de membres toujours exact
CREATE FUNCTION trg_chat_members_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d integer := 0;
  cid bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    cid := NEW.chat_id;
    IF NEW.status IN ('owner','admin','member','restricted') THEN d := 1; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    cid := OLD.chat_id;
    IF OLD.status IN ('owner','admin','member','restricted') THEN d := -1; END IF;
  ELSE
    cid := NEW.chat_id;
    IF NEW.status IN ('owner','admin','member','restricted') THEN d := d + 1; END IF;
    IF OLD.status IN ('owner','admin','member','restricted') THEN d := d - 1; END IF;
  END IF;
  IF d <> 0 THEN
    UPDATE chats SET members_count = members_count + d WHERE id = cid;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER chat_members_count AFTER INSERT OR UPDATE OF status OR DELETE ON chat_members
  FOR EACH ROW EXECUTE FUNCTION trg_chat_members_count();

-- 11.4  @pseudo unique sur tout SOCIAX (personnes, groupes, canaux)
CREATE FUNCTION trg_sync_username() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  kind text := TG_ARGV[0];
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM username_registry WHERE owner_kind = kind AND owner_id = OLD.id;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.username IS NOT DISTINCT FROM OLD.username THEN RETURN NEW; END IF;
    DELETE FROM username_registry WHERE owner_kind = kind AND owner_id = NEW.id;
  END IF;
  IF NEW.username IS NOT NULL THEN
    INSERT INTO username_registry (username_lower, owner_kind, owner_id) VALUES (lower(NEW.username), kind, NEW.id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER users_username AFTER INSERT OR UPDATE OF username OR DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION trg_sync_username('user');
CREATE TRIGGER chats_username AFTER INSERT OR UPDATE OF username OR DELETE ON chats
  FOR EACH ROW EXECUTE FUNCTION trg_sync_username('chat');

-- 11.5  Le journal des UX est en « ajout seulement »
CREATE FUNCTION trg_forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'la table % est en ajout seulement (aucune modification ni suppression)', TG_TABLE_NAME;
END $$;
CREATE TRIGGER ux_transactions_append_only BEFORE UPDATE OR DELETE ON ux_transactions
  FOR EACH ROW EXECUTE FUNCTION trg_forbid_change();

-- 11.6  Nombre de messages non lus d'une discussion pour une personne (plafonné pour rester rapide)
CREATE FUNCTION unread_count(p_user bigint, p_chat bigint, p_cap integer DEFAULT 1000) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT count(*)::integer FROM (
    SELECT 1
      FROM messages m
      JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = p_user
     WHERE m.chat_id = p_chat
       AND m.id > cm.last_read_message_id
       AND m.deleted_at IS NULL
       AND m.kind <> 'service'
       AND m.sender_id IS DISTINCT FROM p_user
       AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.user_id = p_user AND h.chat_id = m.chat_id AND h.message_id = m.id)
     LIMIT p_cap
  ) t
$$;

-- 11.7  UX : ajouter ou retirer des UX, de façon atomique et sans doublon (clé d'idempotence)
--       Renvoie l'identifiant de la ligne du journal. Erreur 'insufficient_ux' (SQLSTATE UX001) si le solde est insuffisant.
CREATE FUNCTION ux_apply(
  p_user bigint, p_amount bigint, p_kind text,
  p_idem text DEFAULT NULL, p_counterparty bigint DEFAULT NULL, p_payment bigint DEFAULT NULL,
  p_chat bigint DEFAULT NULL, p_message bigint DEFAULT NULL, p_note text DEFAULT NULL
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_balance bigint;
  v_id bigint;
BEGIN
  IF p_amount = 0 THEN RAISE EXCEPTION 'le montant ne peut pas être zéro'; END IF;
  INSERT INTO wallets (user_id) VALUES (p_user) ON CONFLICT (user_id) DO NOTHING;
  SELECT ux_balance INTO v_balance FROM wallets WHERE user_id = p_user FOR UPDATE;   -- verrou : deux achats simultanés ne peuvent pas se croiser
  IF p_idem IS NOT NULL THEN
    SELECT id INTO v_id FROM ux_transactions WHERE user_id = p_user AND idempotency_key = p_idem;
    IF FOUND THEN RETURN v_id; END IF;                                               -- même demande rejouée : on ne refait rien
  END IF;
  IF v_balance + p_amount < 0 THEN
    RAISE EXCEPTION 'insufficient_ux' USING ERRCODE = 'UX001', DETAIL = format('solde %s, demandé %s', v_balance, p_amount);
  END IF;
  UPDATE wallets SET ux_balance = v_balance + p_amount, updated_at = now() WHERE user_id = p_user;
  INSERT INTO ux_transactions (user_id, amount, balance_after, kind, counterparty_id, chat_id, message_id, payment_id, idempotency_key, note)
  VALUES (p_user, p_amount, v_balance + p_amount, p_kind, p_counterparty, p_chat, p_message, p_payment, p_idem, p_note)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- 11.8  UX : envoyer des UX d'une personne à une autre (cadeau, pourboire…). Renvoie l'id de la ligne de l'expéditeur.
CREATE FUNCTION ux_transfer(
  p_from bigint, p_to bigint, p_amount bigint, p_kind_from text, p_kind_to text,
  p_idem text DEFAULT NULL, p_chat bigint DEFAULT NULL, p_message bigint DEFAULT NULL, p_note text DEFAULT NULL
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_id bigint;
BEGIN
  IF p_amount <= 0 THEN RAISE EXCEPTION 'le montant doit être positif'; END IF;
  IF p_from = p_to THEN RAISE EXCEPTION 'on ne peut pas s''envoyer des UX à soi-même'; END IF;
  INSERT INTO wallets (user_id) VALUES (p_from), (p_to) ON CONFLICT (user_id) DO NOTHING;
  PERFORM 1 FROM wallets WHERE user_id IN (p_from, p_to) ORDER BY user_id FOR UPDATE;   -- toujours dans le même ordre : pas de blocage mutuel
  v_id := ux_apply(p_from, -p_amount, p_kind_from, CASE WHEN p_idem IS NULL THEN NULL ELSE p_idem || ':out' END, p_to, NULL, p_chat, p_message, p_note);
  PERFORM ux_apply(p_to, p_amount, p_kind_to, CASE WHEN p_idem IS NULL THEN NULL ELSE p_idem || ':in' END, p_from, NULL, p_chat, p_message, p_note);
  RETURN v_id;
END $$;

-- 11.9  Droit à l'effacement (RGPD) : on anonymise le compte ; les messages restent, signés « Compte supprimé »
CREATE FUNCTION anonymize_user(p_user bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE users
     SET phone_e164 = NULL, email = NULL, username = NULL, first_name = 'Compte supprimé', last_name = NULL, bio = NULL,
         birthday_day = NULL, birthday_month = NULL, birthday_year = NULL, avatar_media_id = NULL, personal_channel_id = NULL,
         twofa_hash = NULL, twofa_hint = NULL, premium_until = NULL, deleted_at = COALESCE(deleted_at, now())
   WHERE id = p_user;
  DELETE FROM sessions WHERE user_id = p_user;               -- supprime aussi les jetons de notification (cascade)
  DELETE FROM qr_login_tokens WHERE approved_by_user_id = p_user;
  DELETE FROM contacts WHERE owner_id = p_user OR contact_id = p_user;
  DELETE FROM blocks WHERE blocker_id = p_user OR blocked_id = p_user;
  DELETE FROM close_friends WHERE owner_id = p_user OR friend_id = p_user;
  DELETE FROM user_privacy WHERE user_id = p_user;
  DELETE FROM privacy_exceptions WHERE user_id = p_user OR target_user_id = p_user;
  DELETE FROM user_settings WHERE user_id = p_user;
  DELETE FROM chat_folders WHERE owner_id = p_user;
  DELETE FROM story_views WHERE viewer_id = p_user;
  UPDATE stories SET deleted_at = now() WHERE owner_user_id = p_user AND deleted_at IS NULL;
  UPDATE chat_members SET status = 'left' WHERE user_id = p_user AND status <> 'left';
END $$;

-- 11.10  Un statut est-il visible pour cette personne ? (une seule règle, utilisée partout : liste, profil, téléchargement du fichier)
--        Le propriétaire le voit toujours ; les autres seulement s'il n'a pas expiré (ou s'il est gardé sur le profil),
--        s'ils ne sont pas bloqués et s'ils font partie de l'audience choisie.
CREATE FUNCTION story_visible_to(p_story bigint, p_viewer bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM stories s
     WHERE s.id = p_story AND s.deleted_at IS NULL AND s.processing_state = 'published' AND s.owner_user_id IS NOT NULL
       AND (s.owner_user_id = p_viewer OR (
            (s.expires_at > now() OR s.pinned)
            AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = s.owner_user_id AND b.blocked_id = p_viewer)
            AND (s.audience = 'everyone'
              OR (s.audience = 'contacts' AND EXISTS (SELECT 1 FROM contacts c WHERE c.owner_id = s.owner_user_id AND c.contact_id = p_viewer))
              OR (s.audience = 'close_friends' AND EXISTS (SELECT 1 FROM close_friends f WHERE f.owner_id = s.owner_user_id AND f.friend_id = p_viewer))
              OR (s.audience = 'selected' AND EXISTS (SELECT 1 FROM story_audience_users a WHERE a.story_id = s.id AND a.user_id = p_viewer)))))
  )
$$;


-- =====================================================================================================
--  12. DONNÉES DE DÉPART (exemples modifiables : les prix sont à décider par SOCIAX)
-- =====================================================================================================

INSERT INTO app_settings (key, value, description) VALUES
  ('ux_label',            '"UX"'::jsonb,                'Nom de la monnaie interne'),
  ('currency',            '"EUR"'::jsonb,               'Monnaie des paiements réels'),
  ('max_file_bytes',      '4294967296'::jsonb,          'Taille maximale d''un fichier (4 Go)'),
  ('max_group_members',   '200000'::jsonb,              'Membres maximum d''un groupe'),
  ('story_durations_h',   '[6,12,24,48]'::jsonb,        'Durées possibles d''un statut, en heures'),
  ('login_code_ttl_s',    '300'::jsonb,                 'Durée de validité d''un code de connexion, en secondes'),
  ('login_code_max_attempts', '5'::jsonb,               'Essais maximum par code'),
  ('chat_events_retention_days', '30'::jsonb,           'Durée de conservation du journal de synchronisation')
ON CONFLICT (key) DO NOTHING;

-- Prestataires : tous DÉSACTIVÉS tant que l'adaptateur n'est pas écrit et testé
INSERT INTO payment_providers (code, display_name, enabled, supports_payout) VALUES
  ('card_provider',  'Carte bancaire (prestataire à choisir)', false, false),
  ('paypal',         'PayPal',                                 false, false),
  ('mobile_money',   'Mobile Money (prestataire à choisir)',   false, false)
ON CONFLICT (code) DO NOTHING;

-- Exemples de forfaits d'UX (prix en centimes d'euro)
INSERT INTO ux_packages (label, ux_amount, bonus_ux, price_cents, position) VALUES
  ('Petit',   50,   0,  99, 1),
  ('Moyen',  250,  10, 449, 2),
  ('Grand', 1000, 100, 1699, 3)
ON CONFLICT DO NOTHING;


-- =====================================================================================================
--  13. RÔLE DE L'APPLICATION (droits minimum) — à adapter puis exécuter À PART, en dehors de ce fichier
-- =====================================================================================================
--  Ne jamais écrire le mot de passe dans un fichier : le donner à la commande depuis le gestionnaire de secrets.
--
--    CREATE ROLE sociax_app LOGIN PASSWORD '<à fournir depuis le gestionnaire de secrets>';
--    ALTER ROLE sociax_app SET search_path = sociax, public;
--    GRANT USAGE ON SCHEMA sociax TO sociax_app;
--    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sociax TO sociax_app;
--    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA sociax TO sociax_app;
--    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA sociax TO sociax_app;
--    REVOKE UPDATE, DELETE ON sociax.ux_transactions FROM sociax_app;     -- le journal des UX ne se modifie pas
--    REVOKE DELETE ON sociax.users FROM sociax_app;                       -- on anonymise, on ne supprime pas
--
--  Si la base est exposée par une API automatique (Supabase…), activer en plus la sécurité par ligne :
--    ALTER TABLE sociax.<table> ENABLE ROW LEVEL SECURITY;   (pour chaque table, sans règle = accès refusé aux clients)

COMMIT;
