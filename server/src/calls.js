import crypto from 'node:crypto';
import { config } from './config.js';
import { limiter } from './security.js';

// Appels audio / vidéo.
// Le serveur ne transporte PAS le son ni l'image : il fait sonner l'autre téléphone, relaie les messages de mise en relation
// (offre, réponse, candidats ICE : contenu opaque, défini par l'application) et tient le journal dans la table « calls ».
// Le son et l'image passent directement entre les deux téléphones, ou par un serveur TURN quand c'est impossible.
//
// Messages WebSocket envoyés par l'application :
//   call.invite      {callee_id, is_video, client_call_id?, offer?}
//   call.accept      {call_id, answer?}
//   call.decline     {call_id}
//   call.hangup      {call_id}
//   call.signal      {call_id, data}                  (relayé tel quel à l'autre personne)
//   call.diagnostics {call_id, data}                  (journal technique de cet appareil, gardé dans la base)
// Messages reçus :
//   call.created {call_id, client_call_id, callee_online}   call.ringing {call_id}    call.incoming {call_id, caller_id, is_video, offer?}
//   call.accepted {call_id, answer?}    call.state {call_id, state}    call.signal {call_id, data}
//   call.ended {call_id, state, reason, duration_seconds}   call.resume {call_id, ...}   call.error {code, client_call_id?, call_id?}
export function setupCalls(app, pool, rt) {
  const calls = new Map();            // call_id -> appel en cours (sonnerie ou conversation)
  const busy = new Map();             // user_id -> call_id
  const inviteLimit = limiter(10, 60_000);
  const MAX = 32 * 1024;

  const err = (uid, code, extra = {}) => rt.sendToUser(uid, { type: 'call.error', code, ...extra });
  const peerOf = (call, uid) => (uid === call.caller ? call.callee : call.caller);
  const small = (d) => d !== undefined && JSON.stringify(d).length <= MAX;
  const getCall = (uid, msg) => {
    const c = Number.isInteger(msg.call_id) ? calls.get(msg.call_id) : null;
    if (!c || (c.caller !== uid && c.callee !== uid)) { err(uid, 'unknown_call', { call_id: msg.call_id }); return null; }
    return c;
  };

  async function finish(call, state, reason) {
    if (!calls.delete(call.id)) return;                          // déjà terminé
    clearTimeout(call.ringTimer);
    for (const t of call.grace.values()) clearTimeout(t);
    if (busy.get(call.caller) === call.id) busy.delete(call.caller);
    if (busy.get(call.callee) === call.id) busy.delete(call.callee);
    if (call.pushed && call.state === 'ringing') app.push.notifyCallCancel(call, state).catch(() => {});   // le téléphone réveillé par la notification arrête de sonner
    let duration = null;
    try {
      const r = await pool.query(
        `UPDATE calls SET state = $2, end_reason = $3, ended_at = now() WHERE id = $1 RETURNING duration_seconds`, [call.id, state, reason]);
      duration = r.rows[0]?.duration_seconds ?? null;
    } catch (e) { app.log.warn({ err: e.message }, 'call finish'); }
    const out = { type: 'call.ended', call_id: call.id, state, reason, duration_seconds: duration };
    rt.sendToUser(call.caller, out);
    if (state !== 'busy') rt.sendToUser(call.callee, out);        // l'appelé occupé n'a jamais vu cet appel : on ne le dérange pas
    // ligne « appel » dans la discussion privée, comme dans Telegram
    try {
      await pool.query(
        `INSERT INTO messages (chat_id, sender_id, kind, payload)
         SELECT chat_id, $3, 'service', $4::jsonb FROM private_chats WHERE user_low = LEAST($1::bigint,$2::bigint) AND user_high = GREATEST($1::bigint,$2::bigint)`,
        [call.caller, call.callee, call.caller, JSON.stringify({ action: 'call', call_id: call.id, is_video: call.video, state, reason, duration_seconds: duration })]);
    } catch (e) { app.log.warn({ err: e.message }, 'call service message'); }
  }

  function deliver(call) {                                        // fait sonner l'appelé s'il est connecté
    if (call.delivered || call.state !== 'ringing' || !rt.isOnline(call.callee)) return;
    call.delivered = true;
    pool.query('UPDATE calls SET received_at = now() WHERE id = $1', [call.id]).catch(() => {});
    rt.sendToUser(call.callee, { type: 'call.incoming', call_id: call.id, caller_id: call.caller, is_video: call.video, ...(call.offer !== undefined ? { offer: call.offer } : {}) });
    rt.sendToUser(call.caller, { type: 'call.ringing', call_id: call.id });
    for (const s of call.queue.splice(0)) rt.sendToUser(call.callee, { type: 'call.signal', call_id: call.id, data: s });
  }

  rt.handle('call.invite', async (uid, msg) => {
    const cid = typeof msg.client_call_id === 'string' ? msg.client_call_id.slice(0, 64) : undefined;
    if (!inviteLimit(`c:${uid}`)) return err(uid, 'rate_limited', { client_call_id: cid });
    if (!Number.isInteger(msg.callee_id) || msg.callee_id === uid || typeof msg.is_video !== 'boolean') return err(uid, 'invalid', { client_call_id: cid });
    if (msg.offer !== undefined && !small(msg.offer)) return err(uid, 'too_large', { client_call_id: cid });
    if (busy.has(uid)) return err(uid, 'already_in_call', { client_call_id: cid, call_id: busy.get(uid) });

    const u = await pool.query(
      `SELECT u.id, COALESCE(p.calls,'everyone') AS calls_rule,
              EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = u.id AND b.blocked_id = $2) AS blocked_me,
              EXISTS (SELECT 1 FROM contacts c WHERE c.owner_id = u.id AND c.contact_id = $2) AS has_me
         FROM users u LEFT JOIN user_privacy p ON p.user_id = u.id
        WHERE u.id = $1 AND u.deleted_at IS NULL AND u.banned_at IS NULL AND NOT u.is_bot`, [msg.callee_id, uid]);
    const t = u.rows[0];
    if (!t) return err(uid, 'not_found', { client_call_id: cid });
    if (t.blocked_me || t.calls_rule === 'nobody' || (t.calls_rule === 'contacts' && !t.has_me)) return err(uid, 'unavailable', { client_call_id: cid });

    const ins = await pool.query(`INSERT INTO calls (caller_id, callee_id, is_video) VALUES ($1,$2,$3) RETURNING id`, [uid, msg.callee_id, msg.is_video]);
    const call = { id: ins.rows[0].id, caller: uid, callee: msg.callee_id, video: msg.is_video, state: 'ringing', offer: msg.offer, delivered: false, queue: [], grace: new Map(), ringTimer: null };
    calls.set(call.id, call);
    if (busy.has(call.callee)) {                                   // l'autre est déjà en ligne
      busy.set(uid, call.id);
      rt.sendToUser(uid, { type: 'call.created', call_id: call.id, client_call_id: cid, callee_online: true });
      return finish(call, 'busy', 'busy');
    }
    busy.set(call.caller, call.id);
    busy.set(call.callee, call.id);
    rt.sendToUser(uid, { type: 'call.created', call_id: call.id, client_call_id: cid, callee_online: rt.isOnline(call.callee) });
    call.ringTimer = setTimeout(() => finish(call, 'missed', 'missed'), config.callRingSeconds * 1000);
    call.ringTimer.unref?.();
    deliver(call);
    if (!rt.isOnline(call.callee)) app.push.notifyCall(call).then((sent) => { call.pushed = sent; }).catch(() => {});   // appelé hors ligne : on le réveille
  });

  rt.handle('call.accept', async (uid, msg) => {
    const call = getCall(uid, msg);
    if (!call) return;
    if (call.callee !== uid || call.state !== 'ringing') return err(uid, 'bad_state', { call_id: call.id });
    if (msg.answer !== undefined && !small(msg.answer)) return err(uid, 'too_large', { call_id: call.id });
    call.state = 'accepted';
    clearTimeout(call.ringTimer);
    await pool.query(`UPDATE calls SET state = 'accepted', accepted_at = now() WHERE id = $1`, [call.id]);
    rt.sendToUser(call.caller, { type: 'call.accepted', call_id: call.id, ...(msg.answer !== undefined ? { answer: msg.answer } : {}) });
    rt.sendToUser(call.callee, { type: 'call.state', call_id: call.id, state: 'accepted' });   // les autres appareils de l'appelé arrêtent de sonner
  });

  rt.handle('call.decline', async (uid, msg) => {
    const call = getCall(uid, msg);
    if (!call) return;
    if (call.callee !== uid || call.state !== 'ringing') return err(uid, 'bad_state', { call_id: call.id });
    await finish(call, 'declined', 'declined');
  });

  rt.handle('call.hangup', async (uid, msg) => {
    const call = getCall(uid, msg);
    if (!call) return;
    if (call.state === 'accepted') return finish(call, 'ended', 'hangup');
    if (uid === call.caller) return finish(call, 'missed', 'missed');      // l'appelant annule avant la réponse
    return finish(call, 'declined', 'declined');
  });

  rt.handle('call.signal', async (uid, msg) => {
    const call = getCall(uid, msg);
    if (!call) return;
    if (!small(msg.data)) return err(uid, 'too_large', { call_id: call.id });
    const to = peerOf(call, uid);
    if (to === call.callee && !call.delivered) { if (call.queue.length < 100) call.queue.push(msg.data); return; }
    rt.sendToUser(to, { type: 'call.signal', call_id: call.id, data: msg.data });
  });

  // Journal technique envoyé par chaque téléphone : sert à comprendre pourquoi un appel a échoué
  rt.handle('call.diagnostics', async (uid, msg) => {
    if (!Number.isInteger(msg.call_id) || !small(msg.data)) return err(uid, 'invalid', { call_id: msg.call_id });
    await pool.query(
      `UPDATE calls SET diagnostics = COALESCE(diagnostics, '{}'::jsonb) || jsonb_build_object(CASE WHEN caller_id = $2 THEN 'caller' ELSE 'callee' END, $3::jsonb)
        WHERE id = $1 AND (caller_id = $2 OR callee_id = $2)`, [msg.call_id, uid, JSON.stringify(msg.data)]);
  });

  // Un téléphone se (re)connecte : il reçoit les appels qui sonnent, ou reprend l'appel en cours
  rt.onReady(async (uid) => {
    const id = busy.get(uid);
    const call = id && calls.get(id);
    if (!call) return;
    clearTimeout(call.grace.get(uid));
    call.grace.delete(uid);
    if (call.state === 'ringing' && call.callee === uid) deliver(call);
    else if (call.state === 'accepted') rt.sendToUser(uid, { type: 'call.resume', call_id: call.id, peer_id: peerOf(call, uid), is_video: call.video, state: 'accepted' });
  });

  // Le dernier téléphone d'une personne se déconnecte : délai de grâce (coupure réseau), puis l'appel se termine
  rt.onOffline((uid) => {
    const call = calls.get(busy.get(uid));
    if (!call) return;
    if (call.state === 'ringing' && uid === call.callee) return;       // il peut se reconnecter pendant la sonnerie
    const t = setTimeout(() => {
      if (rt.isOnline(uid) || !calls.has(call.id)) return;
      finish(call, call.state === 'accepted' ? 'ended' : 'missed', call.state === 'accepted' ? 'disconnect' : 'missed');
    }, config.callGraceSeconds * 1000);
    t.unref?.();
    call.grace.set(uid, t);
  });

  return { activeCount: () => calls.size, stop: () => { for (const c of calls.values()) { clearTimeout(c.ringTimer); for (const t of c.grace.values()) clearTimeout(t); } } };
}

// Identifiants temporaires pour le serveur TURN (méthode « REST API » de coturn)
export function turnCredentials(userId) {
  const servers = [];
  if (config.stunUrls.length) servers.push({ urls: config.stunUrls });
  if (config.turnUrls.length && config.turnSecret) {
    const username = `${Math.floor(Date.now() / 1000) + config.turnTtlSeconds}:${userId}`;
    const credential = crypto.createHmac('sha1', config.turnSecret).update(username).digest('base64');
    servers.push({ urls: config.turnUrls, username, credential });
  }
  return { ice_servers: servers, ttl_seconds: config.turnTtlSeconds };
}
