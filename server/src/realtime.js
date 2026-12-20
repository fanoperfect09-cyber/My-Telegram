import pg from 'pg';
import { config } from './config.js';
import { ACTIVE, loadMessage } from './chatlib.js';
import { sha256 } from './security.js';
import { limiter } from './security.js';

// Temps réel : un téléphone ouvre une connexion WebSocket sur /ws et envoie d'abord {"type":"auth","token":"..."}
// (le jeton ne passe pas dans l'adresse, donc pas dans les journaux). Ensuite il reçoit :
//   {"type":"event", "seq", "chat_id", "event", "message_ids", "actor_id", "payload", "message"?}
//   {"type":"typing", "chat_id", "user_id"}
// Il peut envoyer {"type":"typing","chat_id":N} et {"type":"ping"}.
export function setupRealtime(app, pool) {
  const hub = new Map();                                   // user_id -> Set(socket)
  const typingLimit = limiter(1, 2000);
  const handlers = new Map();                              // type de message -> fonction (appels, etc.)
  const readyHooks = [];
  const offlineHooks = [];
  const eventHooks = [];                                   // appelés pour chaque événement, même si personne n'est connecté (notifications push)

  const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  const sendToUser = (uid, obj) => { for (const ws of hub.get(uid) || []) send(ws, obj); };

  app.get('/ws', { websocket: true }, (ws, req) => {
    let userId = null;
    let alive = true;
    const timer = setTimeout(() => { if (!userId) ws.close(4401, 'auth timeout'); }, 10_000);
    ws.on('pong', () => { alive = true; });
    const beat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; try { ws.ping(); } catch { /* fermée */ } }, 30_000);

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      try {
        if (!userId) {
          if (msg.type !== 'auth' || typeof msg.token !== 'string') return ws.close(4401, 'auth required');
          const u = await app.authenticateToken(msg.token);
          if (!u) return ws.close(4401, 'bad token');
          userId = u.user.id;
          clearTimeout(timer);
          if (!hub.has(userId)) hub.set(userId, new Set());
          hub.get(userId).add(ws);
          send(ws, { type: 'ready', user_id: userId });
          for (const h of readyHooks) await h(userId, ws);
          return;
        }
        if (msg.type === 'ping') return send(ws, { type: 'pong' });
        if (handlers.has(msg.type)) return await handlers.get(msg.type)(userId, msg, ws);
        if (msg.type === 'typing' && Number.isInteger(msg.chat_id)) {
          if (!typingLimit(`${userId}:${msg.chat_id}`)) return;
          const r = await pool.query(
            `SELECT user_id FROM chat_members WHERE chat_id = $1 AND status = ANY($2) AND (user_id = $3 OR user_id = ANY($4))`,
            [msg.chat_id, ACTIVE, userId, [...hub.keys()]]);
          if (!r.rows.some((x) => x.user_id === userId)) return;               // je dois être membre
          for (const x of r.rows) if (x.user_id !== userId) sendToUser(x.user_id, { type: 'typing', chat_id: msg.chat_id, user_id: userId });
        }
      } catch (e) {
        app.log.warn({ err: e.message }, 'ws message');
      }
    });
    ws.on('close', () => {
      clearTimeout(timer); clearInterval(beat);
      if (userId && hub.has(userId)) {
        hub.get(userId).delete(ws);
        if (!hub.get(userId).size) {
          hub.delete(userId);
          for (const h of offlineHooks) Promise.resolve(h(userId)).catch(() => {});
          pool.query('UPDATE users SET last_seen_at = now() WHERE id = $1', [userId]).catch(() => {});
        }
      }
    });
    ws.on('error', () => {});
  });

  // ---- diffusion d'un événement aux membres connectés ----
  let queue = Promise.resolve();
  const dispatch = (seq) => { queue = queue.then(() => deliver(seq)).catch((e) => app.log.warn({ err: e.message }, 'dispatch')); };

  async function deliver(seq) {
    const online = [...hub.keys()];
    const er = await pool.query('SELECT seq, chat_id, type, message_ids, actor_id, payload, created_at FROM chat_events WHERE seq = $1', [seq]);
    const ev = er.rows[0];
    if (!ev) return;
    let message = null;
    if (['new_message', 'edit_message'].includes(ev.type) && ev.message_ids?.length) {
      const c = await pool.query('SELECT type, signatures FROM chats WHERE id = $1', [ev.chat_id]);
      message = await loadMessage(pool, ev.chat_id, ev.message_ids[0], c.rows[0]);
    }
    for (const h of eventHooks) { try { await h(ev, message, online); } catch (e) { app.log.warn({ err: e.message }, 'event hook'); } }
    if (!online.length) return;
    const mr = await pool.query('SELECT user_id FROM chat_members WHERE chat_id = $1 AND user_id = ANY($2) AND status = ANY($3)', [ev.chat_id, online, ACTIVE]);
    if (!mr.rowCount) return;
    const out = { type: 'event', seq: ev.seq, chat_id: ev.chat_id, event: ev.type, message_ids: ev.message_ids, actor_id: ev.actor_id, payload: ev.payload, created_at: ev.created_at, ...(message ? { message } : {}) };
    for (const m of mr.rows) sendToUser(m.user_id, out);
  }

  // ---- comment le serveur est prévenu d'un nouvel événement ----
  let stopped = false;
  let listener = null;
  let pollTimer = null;
  let lastSeq = 0;

  async function startPoll() {
    const r = await pool.query('SELECT COALESCE(max(seq),0) AS m FROM chat_events');
    lastSeq = r.rows[0].m;
    pollTimer = setInterval(async () => {
      try {
        const x = await pool.query('SELECT seq FROM chat_events WHERE seq > $1 ORDER BY seq LIMIT 200', [lastSeq]);
        for (const row of x.rows) { lastSeq = row.seq; dispatch(row.seq); }
      } catch (e) { app.log.warn({ err: e.message }, 'poll'); }
    }, 300);
  }

  async function startListen() {
    if (stopped) return;
    const client = new pg.Client({ connectionString: config.databaseUrl });
    listener = client;
    const retry = () => { if (!stopped) setTimeout(startListen, 2000).unref(); };
    client.on('error', (e) => { app.log.warn({ err: e.message }, 'listen'); });
    client.on('end', retry);
    client.on('notification', (n) => {
      try { dispatch(JSON.parse(n.payload).seq); } catch { /* notification illisible */ }
    });
    try {
      await client.connect();
      await client.query('LISTEN sociax_chat_events');
      app.log.info('temps réel : écoute de PostgreSQL active');
    } catch (e) {
      app.log.warn({ err: e.message }, 'listen connect');
      client.end().catch(() => {});
    }
  }

  return {
    async start() { if (config.realtime === 'poll') await startPoll(); else await startListen(); },
    async stop() {
      stopped = true;
      clearInterval(pollTimer);
      for (const set of hub.values()) for (const ws of set) ws.close(1001, 'arrêt du serveur');
      if (listener) await listener.end().catch(() => {});
    },
    onlineCount: () => hub.size,
    sendToUser,
    isOnline: (uid) => (hub.get(uid)?.size || 0) > 0,
    handle: (type, fn) => handlers.set(type, fn),
    onReady: (fn) => readyHooks.push(fn),
    onOffline: (fn) => offlineHooks.push(fn),
    onEvent: (fn) => eventHooks.push(fn),
  };
}
