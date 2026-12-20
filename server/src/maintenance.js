import { addEvent, checkCanSend, getMember } from './chatlib.js';

// Envoie les messages programmés arrivés à échéance (en vérifiant à nouveau les droits au moment de l'envoi)
export async function sendDueScheduled(pool, log) {
  const due = await pool.query(
    `UPDATE scheduled_messages SET status = 'sent' WHERE id IN (
       SELECT id FROM scheduled_messages WHERE status = 'pending' AND send_at <= now() ORDER BY send_at LIMIT 50 FOR UPDATE SKIP LOCKED)
     RETURNING id, chat_id, sender_id, draft`);
  for (const s of due.rows) {
    try {
      const mem = await getMember(pool, s.chat_id, s.sender_id);
      if (!mem) throw new Error('plus membre');
      checkCanSend(mem, { media: s.draft.kind !== 'text' });
      const r = await pool.query(
        `INSERT INTO messages (chat_id, sender_id, kind, text, media_id, silent, reply_to_id, noforwards) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [s.chat_id, s.sender_id, s.draft.kind, s.draft.text, s.draft.media_id, !!s.draft.silent, s.draft.reply_to_id, !!mem.noforwards]);
      await pool.query('UPDATE scheduled_messages SET sent_message_id = $2 WHERE id = $1', [s.id, r.rows[0].id]);
    } catch (e) {
      log.warn({ err: e.message, id: s.id }, 'message programmé non envoyé');
      await pool.query("UPDATE scheduled_messages SET status = 'failed' WHERE id = $1", [s.id]);
    }
  }
}

// Tâches de nettoyage régulières (une seule instance du serveur doit les lancer).
export function startMaintenance(pool, log) {
  const run = async (name, fn) => { try { await fn(); } catch (e) { log.warn({ err: e.message }, `maintenance ${name}`); } };

  const quick = setInterval(() => run('programmés', () => sendDueScheduled(pool, log)), 10_000);

  // chaque minute : messages éphémères arrivés à échéance
  const minute = setInterval(() => run('éphémères', async () => {
    const r = await pool.query(
      `UPDATE messages SET deleted_at = now(), text = NULL, entities = NULL, payload = NULL, media_id = NULL
        WHERE expires_at <= now() AND deleted_at IS NULL RETURNING chat_id, id`);
    const byChat = new Map();
    for (const row of r.rows) byChat.set(row.chat_id, [...(byChat.get(row.chat_id) || []), row.id]);
    for (const [chat, ids] of byChat) await addEvent(pool, chat, 'delete_messages', ids, null, { reason: 'expired' });
  }), 60_000);

  // chaque heure : codes anciens, journal de synchronisation, statuts expirés
  const hour = setInterval(() => run('nettoyage', async () => {
    await pool.query(`DELETE FROM auth_codes WHERE created_at < now() - interval '1 day'`);
    await pool.query(`DELETE FROM bot_updates WHERE created_at < now() - interval '1 day'`);
    await pool.query(`DELETE FROM secret_messages WHERE expires_at < now()`);
    await pool.query(`DELETE FROM bot_inline_queries WHERE created_at < now() - interval '1 hour'`);
    await pool.query(`UPDATE group_calls SET ended_at = now() WHERE ended_at IS NULL AND started_at < now() - interval '12 hours'`);
    await pool.query(`DELETE FROM bot_callback_queries WHERE created_at < now() - interval '1 day'`);
    await pool.query(`DELETE FROM qr_login_tokens WHERE expires_at < now() - interval '1 day'`);
    const keep = await pool.query(`SELECT value FROM app_settings WHERE key = 'chat_events_retention_days'`);
    const days = keep.rowCount ? Number(keep.rows[0].value) : 30;
    await pool.query(`DELETE FROM chat_events WHERE created_at < now() - make_interval(days => $1)`, [days]);
    await pool.query(`UPDATE uploads SET state = 'expired' WHERE state = 'uploading' AND expires_at < now()`);
  }), 3_600_000);

  quick.unref(); minute.unref(); hour.unref();
  return () => { clearInterval(quick); clearInterval(minute); clearInterval(hour); };
}
