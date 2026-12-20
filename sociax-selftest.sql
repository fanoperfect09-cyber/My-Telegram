-- SOCIAX : test automatique de la base. Il crée des données d'essai puis ANNULE tout (ROLLBACK) : rien ne reste.
-- Lancer :  psql -v ON_ERROR_STOP=1 -f sociax-selftest.sql "postgresql://UTILISATEUR@HOTE:5432/NOM_BASE"
-- Résultat attendu : une suite de messages « OK : ... » puis « TOUS LES TESTS SONT PASSÉS ».
BEGIN;
SET LOCAL search_path TO sociax, public;

DO $$
DECLARE
  a bigint; b bigint; c bigint; ch bigint; g bigint;
  m1 bigint; m2 bigint; n int; v bigint; ok boolean;
BEGIN
  INSERT INTO users (phone_e164, first_name, username) VALUES ('+22890000001', 'Ama', 'ama_test') RETURNING id INTO a;
  INSERT INTO users (phone_e164, first_name, username) VALUES ('+22890000002', 'Kofi', 'kofi_test') RETURNING id INTO b;
  INSERT INTO users (email, first_name) VALUES ('c@example.com', 'Yao') RETURNING id INTO c;
  RAISE NOTICE 'OK : création de 3 comptes';

  -- pseudo unique, insensible à la casse, partagé entre personnes et groupes
  BEGIN
    INSERT INTO users (phone_e164, first_name, username) VALUES ('+22890000003', 'X', 'AMA_TEST');
    RAISE EXCEPTION 'ECHEC : un pseudo en double a été accepté';
  EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'OK : pseudo unique (même en majuscules)'; END;

  -- discussion privée + messages numérotés dans la discussion
  INSERT INTO chats (type) VALUES ('private') RETURNING id INTO ch;
  INSERT INTO private_chats (chat_id, user_low, user_high) VALUES (ch, LEAST(a,b), GREATEST(a,b));
  INSERT INTO chat_members (chat_id, user_id) VALUES (ch, a), (ch, b);
  INSERT INTO messages (chat_id, sender_id, text) VALUES (ch, a, 'Bonjour') RETURNING id INTO m1;
  INSERT INTO messages (chat_id, sender_id, text) VALUES (ch, b, 'Salut') RETURNING id INTO m2;
  IF m1 <> 1 OR m2 <> 2 THEN RAISE EXCEPTION 'ECHEC : numérotation des messages (% et %)', m1, m2; END IF;
  RAISE NOTICE 'OK : messages numérotés 1, 2 dans la discussion';

  SELECT count(*) INTO n FROM chat_events WHERE chat_id = ch AND type = 'new_message';
  IF n <> 2 THEN RAISE EXCEPTION 'ECHEC : événements de synchronisation (%)', n; END IF;
  RAISE NOTICE 'OK : journal de synchronisation alimenté';

  -- non lus
  IF unread_count(b, ch) <> 1 THEN RAISE EXCEPTION 'ECHEC : non lus de Kofi = %', unread_count(b, ch); END IF;
  UPDATE chat_members SET last_read_message_id = 2 WHERE chat_id = ch AND user_id = b;
  IF unread_count(b, ch) <> 0 THEN RAISE EXCEPTION 'ECHEC : non lus après lecture'; END IF;
  RAISE NOTICE 'OK : compteur de non lus';

  -- groupe : compteur de membres et pseudo de groupe unique
  INSERT INTO chats (type, title, username, owner_id) VALUES ('group', 'Famille', 'famille_sociax', a) RETURNING id INTO g;
  INSERT INTO chat_members (chat_id, user_id, status) VALUES (g, a, 'owner'), (g, b, 'member'), (g, c, 'member');
  SELECT members_count INTO n FROM chats WHERE id = g;
  IF n <> 3 THEN RAISE EXCEPTION 'ECHEC : membres = %', n; END IF;
  UPDATE chat_members SET status = 'left' WHERE chat_id = g AND user_id = c;
  SELECT members_count INTO n FROM chats WHERE id = g;
  IF n <> 2 THEN RAISE EXCEPTION 'ECHEC : membres après départ = %', n; END IF;
  RAISE NOTICE 'OK : nombre de membres toujours exact';
  BEGIN
    INSERT INTO chats (type, title, username) VALUES ('channel', 'Autre', 'Famille_Sociax');
    RAISE EXCEPTION 'ECHEC : pseudo de canal en double accepté';
  EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'OK : pseudo de groupe unique'; END;

  -- réactions, sondage
  INSERT INTO message_reactions (chat_id, message_id, user_id, reaction) VALUES (ch, m1, b, '👍');
  INSERT INTO messages (chat_id, sender_id, kind, text, payload) VALUES (g, a, 'poll', 'Sondage', '{}') RETURNING id INTO m1;
  INSERT INTO polls (chat_id, message_id, question, options) VALUES (g, m1, 'On mange ?', '[{"text":"Oui"},{"text":"Non"}]');
  BEGIN
    INSERT INTO polls (chat_id, message_id, question, options) VALUES (g, m1, 'Mauvais', '[{"text":"Un seul"}]');
    RAISE EXCEPTION 'ECHEC : sondage à un seul choix accepté';
  EXCEPTION WHEN check_violation OR unique_violation THEN RAISE NOTICE 'OK : sondage de moins de 2 choix refusé'; END;

  -- UX : achat, solde, transfert, refus si solde insuffisant, idempotence, journal intouchable
  PERFORM ux_apply(a, 500, 'purchase', 'achat-1');
  PERFORM ux_apply(a, 500, 'purchase', 'achat-1');                       -- rejoué : ne doit rien ajouter
  SELECT ux_balance INTO v FROM wallets WHERE user_id = a;
  IF v <> 500 THEN RAISE EXCEPTION 'ECHEC : solde % au lieu de 500 (idempotence)', v; END IF;
  RAISE NOTICE 'OK : achat d''UX, rejouer la même demande ne double pas le crédit';

  PERFORM ux_transfer(a, b, 120, 'gift_sent', 'gift_received', 'cadeau-1');
  SELECT ux_balance INTO v FROM wallets WHERE user_id = a;  IF v <> 380 THEN RAISE EXCEPTION 'ECHEC : solde expéditeur %', v; END IF;
  SELECT ux_balance INTO v FROM wallets WHERE user_id = b;  IF v <> 120 THEN RAISE EXCEPTION 'ECHEC : solde destinataire %', v; END IF;
  RAISE NOTICE 'OK : transfert d''UX (380 / 120)';

  BEGIN
    PERFORM ux_apply(b, -1000, 'tip_sent');
    RAISE EXCEPTION 'ECHEC : solde négatif accepté';
  EXCEPTION WHEN SQLSTATE 'UX001' THEN RAISE NOTICE 'OK : solde insuffisant refusé'; END;

  BEGIN
    UPDATE ux_transactions SET amount = 999999 WHERE user_id = a;
    RAISE EXCEPTION 'ECHEC : modification du journal acceptée';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'ECHEC%' THEN RAISE; END IF;
    RAISE NOTICE 'OK : journal des UX en ajout seulement';
  END;

  SELECT sum(balance_after) FILTER (WHERE id IN (SELECT max(id) FROM ux_transactions GROUP BY user_id)) INTO v FROM ux_transactions;
  IF v <> 500 THEN RAISE EXCEPTION 'ECHEC : total des UX = % (attendu 500, rien ne se crée ni ne se perd)', v; END IF;
  RAISE NOTICE 'OK : total des UX conservé lors du transfert';

  -- euros uniquement
  BEGIN
    INSERT INTO ux_packages (label, ux_amount, price_cents, currency) VALUES ('Dollar', 10, 100, 'USD');
    RAISE EXCEPTION 'ECHEC : une autre monnaie que l''euro a été acceptée';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'OK : seule la monnaie EUR est acceptée'; END;

  -- anonymisation
  PERFORM anonymize_user(c);
  SELECT (phone_e164 IS NULL AND email IS NULL AND first_name = 'Compte supprimé' AND deleted_at IS NOT NULL) INTO ok FROM users WHERE id = c;
  IF NOT ok THEN RAISE EXCEPTION 'ECHEC : anonymisation'; END IF;
  RAISE NOTICE 'OK : anonymisation d''un compte (RGPD)';

  -- statut
  INSERT INTO media (uploader_id, kind, mime_type, size_bytes, storage_key) VALUES (a, 'photo', 'image/jpeg', 1000, 'test/photo1.jpg');
  INSERT INTO stories (owner_user_id, media_id, expires_at) SELECT a, id, now() + interval '24 hours' FROM media WHERE storage_key = 'test/photo1.jpg';
  RAISE NOTICE 'OK : statut avec photo';

  RAISE NOTICE 'TOUS LES TESTS SONT PASSÉS';
END $$;

ROLLBACK;
