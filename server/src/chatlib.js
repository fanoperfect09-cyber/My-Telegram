import { forbidden, notFound } from './errors.js';

export const ACTIVE = ['owner', 'admin', 'member', 'restricted'];

// Qui suis-je dans cette discussion ? (null si je n'y suis pas)
export async function getMember(db, chatId, userId) {
  const r = await db.query(
    `SELECT cm.status, cm.admin_rights, cm.restricted_rights, cm.restricted_until, cm.last_read_message_id,
            c.type, c.owner_id, c.default_permissions, c.slow_mode_seconds, c.signatures, c.noforwards, c.deleted_at AS chat_deleted_at, c.title
       FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
      WHERE cm.chat_id = $1 AND cm.user_id = $2`, [chatId, userId]);
  const m = r.rows[0];
  if (!m || !ACTIVE.includes(m.status) || m.chat_deleted_at) return null;
  return m;
}
export async function requireMember(db, chatId, userId) {
  const m = await getMember(db, chatId, userId);
  if (!m) throw notFound('Discussion introuvable');
  return m;
}

export const isAdmin = (m) => m.status === 'owner' || m.status === 'admin';
export function hasRight(m, right) {
  if (m.status === 'owner') return true;
  if (m.status !== 'admin') return false;
  return !m.admin_rights || m.admin_rights[right] !== false;
}

// Ai-je le droit d'écrire / d'envoyer un média ici ?
export function checkCanSend(m, { media = false } = {}) {
  if (m.type === 'channel') {
    if (!hasRight(m, 'post_messages')) throw forbidden('channel_read_only', 'Seuls les administrateurs peuvent publier dans ce canal');
    return;
  }
  if (isAdmin(m)) return;
  const restricted = m.status === 'restricted' && (!m.restricted_until || new Date(m.restricted_until) > new Date());
  const perms = restricted ? (m.restricted_rights || {}) : (m.default_permissions || {});
  if (perms.send_messages !== true) throw forbidden('muted', 'Tu ne peux pas écrire dans cette discussion');
  if (media && perms.send_media === false) throw forbidden('no_media', 'Les médias sont interdits ici');
}

// Journal de synchronisation (les clients rattrapent ce qu'ils ont manqué avec « seq »)
export async function addEvent(db, chatId, type, messageIds, actorId, payload = {}) {
  const r = await db.query(
    `INSERT INTO chat_events (chat_id, type, message_ids, actor_id, payload) VALUES ($1,$2,$3,$4,$5) RETURNING seq`,
    [chatId, type, messageIds, actorId, payload]);
  return r.rows[0].seq;
}

// Forme envoyée aux téléphones. Un message supprimé n'a plus de contenu.
export function publicMessage(row, chat = {}) {
  const deleted = !!row.deleted_at;
  const hideSender = chat.type === 'channel' && !chat.signatures;
  return {
    chat_id: row.chat_id,
    id: row.id,
    sender_id: hideSender ? null : row.sender_id,
    sent_at: row.sent_at,
    edited_at: row.edited_at,
    kind: row.kind,
    text: deleted ? null : row.text,
    entities: deleted ? null : row.entities,
    media_id: deleted ? null : row.media_id,
    media: deleted ? null : row.media || null,
    media_spoiler: row.media_spoiler,
    payload: deleted ? null : row.payload,
    group_id: row.group_id,
    reply_to_id: row.reply_to_id,
    thread_root_id: row.thread_root_id,
    fwd_from_user_id: row.fwd_from_user_id,
    fwd_from_chat_id: row.fwd_from_chat_id,
    fwd_from_message_id: row.fwd_from_message_id,
    fwd_from_name: row.fwd_from_name,
    fwd_from_date: row.fwd_from_date,
    post_author: row.post_author,
    silent: row.silent,
    topic_id: row.topic_id ?? null,
    via_bot_id: row.via_bot_id ?? null,
    noforwards: row.noforwards,
    views: row.views,
    deleted: deleted,
    reactions: row.reactions || [],
  };
}

export const MESSAGE_COLUMNS = `m.chat_id, m.id, m.sender_id, m.sent_at, m.edited_at, m.text, m.entities, m.kind, m.media_id, m.media_spoiler,
  m.payload, m.group_id, m.reply_to_id, m.thread_root_id, m.fwd_from_user_id, m.fwd_from_chat_id, m.fwd_from_message_id, m.fwd_from_name,
  m.fwd_from_date, m.post_author, m.topic_id, m.via_bot_id, m.silent, m.noforwards, m.views, m.deleted_at,
  (SELECT jsonb_build_object('mime_type', md.mime_type, 'size_bytes', md.size_bytes, 'file_name', md.file_name, 'width', md.width, 'height', md.height, 'duration_ms', md.duration_ms) FROM media md WHERE md.id = m.media_id) AS media,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('reaction', r.reaction, 'count', r.n, 'users', r.users) ORDER BY r.n DESC)
              FROM (SELECT reaction, count(*)::int n, (array_agg(user_id))[1:50] AS users FROM message_reactions mr WHERE mr.chat_id = m.chat_id AND mr.message_id = m.id GROUP BY reaction) r),
           '[]'::jsonb) AS reactions`;

export async function loadMessage(db, chatId, id, chat) {
  const r = await db.query(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.chat_id = $1 AND m.id = $2`, [chatId, id]);
  if (!r.rows[0]) return null;
  const msg = publicMessage(r.rows[0], chat);
  if (msg.kind === 'poll') await attachPolls(db, chatId, [msg]);
  return msg;
}

// ---- Sondages : ajoute le champ « poll » (résultats + mon vote) aux messages de type sondage ----
export async function attachPolls(db, chatId, messages, userId = null) {
  const ids = messages.filter((m) => m.kind === 'poll' && !m.deleted).map((m) => m.id);
  if (!ids.length) return messages;
  const r = await db.query(
    `SELECT p.id, p.message_id, p.question, p.options, p.allows_multiple, p.is_quiz, p.correct_option, p.explanation, p.is_anonymous, p.closes_at, p.closed_at,
            COALESCE((SELECT jsonb_object_agg(option_idx, n) FROM (SELECT option_idx, count(*)::int n FROM poll_votes WHERE poll_id = p.id GROUP BY option_idx) x), '{}'::jsonb) AS counts,
            (SELECT count(DISTINCT user_id)::int FROM poll_votes WHERE poll_id = p.id) AS total,
            COALESCE((SELECT array_agg(option_idx ORDER BY option_idx) FROM poll_votes WHERE poll_id = p.id AND user_id = $3), '{}') AS mine
       FROM polls p WHERE p.chat_id = $1 AND p.message_id = ANY($2)`, [chatId, ids, userId]);
  const byMsg = new Map(r.rows.map((x) => [x.message_id, x]));
  for (const m of messages) {
    const p = byMsg.get(m.id);
    if (!p) continue;
    const closed = !!p.closed_at || (p.closes_at && new Date(p.closes_at) <= new Date());
    const voted = p.mine.length > 0;
    m.poll = {
      id: p.id, question: p.question, allows_multiple: p.allows_multiple, is_quiz: p.is_quiz, is_anonymous: p.is_anonymous, closed: !!closed, closes_at: p.closes_at,
      total_voters: p.total, my_votes: p.mine,
      options: p.options.map((o, i) => ({ text: o.text, voters: p.counts[i] || 0 })),
      ...(p.is_quiz && (closed || voted) ? { correct_option: p.correct_option, explanation: p.explanation } : {}),
    };
  }
  return messages;
}
