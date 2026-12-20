import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from './config.js';
import { ACTIVE } from './chatlib.js';

// Notifications push pour réveiller un téléphone dont l'application est fermée.
//
// Vie privée : par défaut, la notification ne contient QUE des numéros (discussion, message, appel).
// L'application se réveille, récupère le message auprès du serveur SOCIAX et affiche elle-même la notification.
// Ainsi Google (Firebase) ne voit jamais le texte des messages ni les noms. Avec PUSH_INCLUDE_PREVIEW=1, un aperçu
// (nom + début du texte) est ajouté : plus simple pour l'application, mais ces informations passent par Google.
//
// Pilotes : « fcm » (Firebase, Android), « memory » (tests), « none » (aucune notification, par défaut).
export function createPush({ pool, log }) {
  const driver = config.pushDriver;
  const sent = [];                                    // pilote « memory » : on garde ce qui aurait été envoyé
  let sa = null;
  let accessToken = null, accessExp = 0, accessPromise = null;

  if (driver === 'fcm') {
    const raw = config.fcmServiceAccountJson || (config.fcmServiceAccountFile && fs.readFileSync(config.fcmServiceAccountFile, 'utf8'));
    if (!raw) throw new Error('PUSH_DRIVER=fcm : FCM_SERVICE_ACCOUNT_FILE ou FCM_SERVICE_ACCOUNT_JSON manquant');
    sa = JSON.parse(raw);
    for (const k of ['client_email', 'private_key', 'project_id']) if (!sa[k]) throw new Error(`compte de service Firebase incomplet (${k})`);
  } else if (!['none', 'memory'].includes(driver)) {
    throw new Error(`PUSH_DRIVER inconnu : ${driver}`);
  }

  const b64u = (b) => Buffer.from(b).toString('base64url');

  async function getAccessToken() {
    if (accessToken && Date.now() < accessExp - 60_000) return accessToken;
    if (accessPromise) return accessPromise;                         // une seule demande à la fois
    accessPromise = (async () => {
      const tokenUrl = config.fcmTokenUrl || sa.token_uri || 'https://oauth2.googleapis.com/token';
      const now = Math.floor(Date.now() / 1000);
      const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const body = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: tokenUrl, iat: now, exp: now + 3600 }));
      const sig = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).sign(sa.private_key).toString('base64url');
      const r = await fetch(tokenUrl, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${body}.${sig}` }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) throw new Error(`Firebase : obtention du jeton refusée (HTTP ${r.status})`);
      const j = await r.json();
      accessToken = j.access_token; accessExp = Date.now() + (Number(j.expires_in) || 3000) * 1000;
      return accessToken;
    })().finally(() => { accessPromise = null; });
    return accessPromise;
  }

  async function sendFcm(token, data, { priority, ttlSeconds, collapseKey }, attempt = 0) {
    const url = `${config.fcmApiBase}/v1/projects/${sa.project_id}/messages:send`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${await getAccessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { token, data, android: { priority: priority === 'high' ? 'HIGH' : 'NORMAL', ttl: `${ttlSeconds}s`, ...(collapseKey ? { collapse_key: collapseKey } : {}) } } }),
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok) return 'ok';
    const text = await r.text().catch(() => '');
    if (r.status === 404 || /UNREGISTERED|registration-token-not-registered/.test(text) || (r.status === 400 && /INVALID_ARGUMENT/.test(text) && /token/i.test(text))) return 'dead';
    if (r.status === 401 && attempt === 0) { accessToken = null; return sendFcm(token, data, { priority, ttlSeconds, collapseKey }, 1); }
    if ((r.status === 429 || r.status >= 500) && attempt < 2) {
      await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
      return sendFcm(token, data, { priority, ttlSeconds, collapseKey }, attempt + 1);
    }
    log.warn({ status: r.status }, 'push refusé');
    return 'error';
  }

  // Envoie la même notification à une liste de jetons (10 à la fois). Les jetons morts sont supprimés de la base.
  async function deliver(tokens, data, opts) {
    if (!tokens.length || driver === 'none') return;
    const payload = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
    const dead = [];
    if (driver === 'memory') {
      for (const t of tokens) sent.push({ token: t, data: payload, ...opts });
      return;
    }
    for (let i = 0; i < tokens.length; i += 10) {
      await Promise.all(tokens.slice(i, i + 10).map(async (t) => {
        try { if ((await sendFcm(t, payload, opts)) === 'dead') dead.push(t); }
        catch (e) { log.warn({ err: e.message }, 'push erreur'); }
      }));
    }
    if (dead.length) await pool.query('DELETE FROM push_tokens WHERE token = ANY($1)', [dead]).catch(() => {});
  }

  const tokensFor = async (userIds) => {
    if (!userIds.length) return [];
    const r = await pool.query(
      `SELECT DISTINCT pt.token FROM push_tokens pt JOIN sessions s ON s.id = pt.session_id
        WHERE s.user_id = ANY($1) AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())`, [userIds]);
    return r.rows.map((x) => x.token);
  };

  return {
    driver, sent, enabled: driver !== 'none',

    // Nouveau message : prévenir les membres qui n'ont aucun appareil connecté en direct
    async notifyMessage(ev, message, onlineIds) {
      if (driver === 'none' || !message || message.deleted || message.silent) return;
      if (message.kind === 'service') {
        if (message.payload?.action !== 'call' || !['missed', 'busy'].includes(message.payload.state)) return;   // seuls les appels manqués
      }
      const r = await pool.query(
        `SELECT cm.user_id FROM chat_members cm
          WHERE cm.chat_id = $1 AND cm.status = ANY($2) AND cm.user_id IS DISTINCT FROM $3
            AND (cm.muted_until IS NULL OR cm.muted_until <= now()) AND NOT (cm.user_id = ANY($4))
            AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = cm.user_id AND b.blocked_id = $3)
          LIMIT 2000`, [ev.chat_id, ACTIVE, ev.actor_id, onlineIds]);
      const tokens = await tokensFor(r.rows.map((x) => x.user_id));
      const data = { type: 'message', chat_id: ev.chat_id, message_id: message.id, sender_id: message.sender_id, kind: message.kind };
      if (config.pushIncludePreview) {
        const u = message.sender_id ? await pool.query('SELECT first_name FROM users WHERE id = $1', [message.sender_id]) : null;
        data.sender_name = u?.rows[0]?.first_name; data.preview = message.text ? message.text.slice(0, 100) : undefined;
      }
      await deliver(tokens, data, { priority: 'high', ttlSeconds: 86400, collapseKey: `chat-${ev.chat_id}` });
    },

    // Appel entrant : réveille le téléphone de l'appelé (priorité maximale, durée de vie = durée de la sonnerie)
    async notifyCall(call) {
      if (driver === 'none') return false;
      const tokens = await tokensFor([call.callee]);
      if (!tokens.length) return false;
      const data = { type: 'call', call_id: call.id, caller_id: call.caller, is_video: call.video };
      if (config.pushIncludePreview) {
        const u = await pool.query('SELECT first_name FROM users WHERE id = $1', [call.caller]);
        data.caller_name = u.rows[0]?.first_name;
      }
      await deliver(tokens, data, { priority: 'high', ttlSeconds: config.callRingSeconds, collapseKey: `call-${call.id}` });
      return true;
    },

    // L'appel est terminé ou annulé : le téléphone arrête de sonner
    async notifyCallCancel(call, state) {
      if (driver === 'none') return;
      const tokens = await tokensFor([call.callee]);
      await deliver(tokens, { type: 'call_cancel', call_id: call.id, state }, { priority: 'high', ttlSeconds: 60, collapseKey: `call-${call.id}` });
    },
  };
}
