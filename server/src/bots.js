import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from './config.js';
import { bad } from './errors.js';
import { ACTIVE } from './chatlib.js';

// ---------- Adresses de webhook : jamais vers un réseau interne ----------
function privateIp(ip) {
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const x = ip.toLowerCase();
  return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb');
}
export async function assertPublicUrl(raw) {
  let u; try { u = new URL(raw); } catch { throw bad('bad_url', 'Adresse invalide'); }
  const local = config.botWebhookAllowLocal;
  if (!(u.protocol === 'https:' || (local && u.protocol === 'http:'))) throw bad('bad_url', 'Le webhook doit être en https');
  if (u.username || u.password) throw bad('bad_url', 'Adresse invalide');
  if (local) return u;
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw bad('bad_url', 'Cette adresse n\'est pas autorisée');
  return u;
}

export const TOKEN_RE = /^(\d{1,15}):([A-Za-z0-9_-]{30,60})$/;

// Vérifie et nettoie les boutons d'un message de robot
export function cleanMarkup(rm) {
  if (rm == null) return null;
  const kb = rm.inline_keyboard;
  if (!Array.isArray(kb) || kb.length > 8) throw bad('bad_markup', 'Clavier invalide (8 lignes maximum)');
  const out = kb.map((row) => {
    if (!Array.isArray(row) || !row.length || row.length > 8) throw bad('bad_markup', 'Une ligne de boutons doit contenir de 1 à 8 boutons');
    return row.map((b) => {
      if (!b || typeof b.text !== 'string' || !b.text.trim() || b.text.length > 64) throw bad('bad_markup', 'Texte de bouton invalide');
      if (b.web_app && typeof b.web_app.url === 'string') {
        let u; try { u = new URL(b.web_app.url); } catch { throw bad('bad_markup', 'Adresse de mini-application invalide'); }
        if (!(u.protocol === 'https:' || (config.botWebhookAllowLocal && u.protocol === 'http:'))) throw bad('bad_markup', 'La mini-application doit être en https');
        return { text: b.text, web_app: { url: u.toString() } };
      }
      if (typeof b.url === 'string') {
        let u; try { u = new URL(b.url); } catch { throw bad('bad_markup', 'Adresse de bouton invalide'); }
        if (!['http:', 'https:'].includes(u.protocol)) throw bad('bad_markup', 'Adresse de bouton invalide');
        return { text: b.text, url: u.toString() };
      }
      if (typeof b.callback_data !== 'string' || !b.callback_data || Buffer.byteLength(b.callback_data) > 64) throw bad('bad_markup', 'callback_data : 1 à 64 octets');
      return { text: b.text, callback_data: b.callback_data };
    });
  });
  return out.length ? { inline_keyboard: out } : null;
}

export function setupBots(app, pool, realtime) {
  const timers = new Set();
  const userBrief = (u) => ({ id: u.id, is_bot: false, first_name: u.first_name, last_name: u.last_name || undefined, username: u.username || undefined });

  async function deliver(bot, update) {
    if (!bot.webhook_url) {
      await pool.query('INSERT INTO bot_updates (bot_id, payload) VALUES ($1,$2)', [bot.user_id, JSON.stringify(update)]);
      return;
    }
    // webhook : jusqu'à 3 essais, en arrière-plan
    (async () => {
      for (let i = 0; i < 3; i++) {
        try {
          const u = await assertPublicUrl(bot.webhook_url);
          const r = await fetch(u, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
            headers: { 'content-type': 'application/json', ...(bot.webhook_secret ? { 'x-sociax-secret': bot.webhook_secret } : {}) }, body: JSON.stringify(update) });
          if (r.ok) return;
        } catch { /* nouvel essai */ }
        await new Promise((res) => { const t = setTimeout(res, 1000 * 2 ** i); timers.add(t); });
      }
      app.log.warn({ bot: bot.user_id }, 'webhook : abandon après 3 essais');
    })();
  }

  // Quels robots de cette discussion doivent voir ce message ?
  async function onEvent(ev, message) {
    if (ev.type !== 'new_message' || !message || message.kind === 'service') return;
    const bots = await pool.query(
      `SELECT b.user_id, b.webhook_url, b.webhook_secret, u.username, c.type, c.title
         FROM chat_members cm JOIN bots b ON b.user_id = cm.user_id JOIN users u ON u.id = b.user_id AND u.deleted_at IS NULL JOIN chats c ON c.id = cm.chat_id
        WHERE cm.chat_id = $1 AND cm.status = ANY($2)`, [ev.chat_id, ACTIVE]);
    if (!bots.rowCount || message.sender_id == null) return;
    const sender = await pool.query('SELECT id, first_name, last_name, username, is_bot FROM users WHERE id = $1', [message.sender_id]);
    if (!sender.rowCount || sender.rows[0].is_bot) return;                       // les robots ne se parlent pas entre eux
    const text = message.text || '';
    const cmd = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]+))?(?:\s|$)/.exec(text);
    let repliedToBot = null;
    if (message.reply_to_id) {
      const r = await pool.query('SELECT sender_id FROM messages WHERE chat_id = $1 AND id = $2', [ev.chat_id, message.reply_to_id]);
      repliedToBot = r.rows[0]?.sender_id ?? null;
    }
    for (const bot of bots.rows) {
      if (bot.type === 'channel') continue;
      const me = (bot.username || '').toLowerCase();
      let want = bot.type === 'private';
      if (!want) {
        if (cmd) want = !cmd[2] || cmd[2].toLowerCase() === me;
        want ||= repliedToBot === bot.user_id;
        want ||= text.toLowerCase().includes(`@${me}`);
      }
      if (!want) continue;
      await deliver(bot, {
        message: { id: message.id, from: userBrief(sender.rows[0]), chat: { id: ev.chat_id, type: bot.type, title: bot.type === 'private' ? undefined : bot.title },
          date: Math.floor(new Date(message.sent_at).getTime() / 1000), kind: message.kind, text: message.text ?? undefined, media_id: message.media_id ?? undefined,
          reply_to_message_id: message.reply_to_id ?? undefined },
      });
    }
  }

  // Appui sur un bouton
  async function callback({ botId, userId, chatId, messageId, data }) {
    const bot = await pool.query('SELECT b.user_id, b.webhook_url, b.webhook_secret FROM bots b WHERE b.user_id = $1', [botId]);
    const u = await pool.query('SELECT id, first_name, last_name, username FROM users WHERE id = $1', [userId]);
    const q = await pool.query('INSERT INTO bot_callback_queries (bot_id, user_id, chat_id, message_id, data) VALUES ($1,$2,$3,$4,$5) RETURNING id', [botId, userId, chatId, messageId, data]);
    await deliver(bot.rows[0], { callback_query: { id: q.rows[0].id, from: userBrief(u.rows[0]), message: { id: messageId, chat: { id: chatId } }, data } });
    return q.rows[0].id;
  }

  async function push(botId, update) {
    const b = await pool.query('SELECT user_id, webhook_url, webhook_secret FROM bots WHERE user_id = $1', [botId]);
    if (b.rowCount) await deliver(b.rows[0], update);
  }
  realtime.onEvent((ev, message) => onEvent(ev, message));
  return { callback, push, stop() { for (const t of timers) clearTimeout(t); } };
}
