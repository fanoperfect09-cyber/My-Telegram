import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { config } from './config.js';
import { createPool } from './db.js';
import { HttpError, unauthorized } from './errors.js';
import { sha256 } from './security.js';
import { setupRealtime } from './realtime.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import chatRoutes from './routes/chats.js';
import walletRoutes from './routes/wallet.js';
import mediaRoutes from './routes/media.js';
import storyRoutes from './routes/stories.js';
import callRoutes from './routes/calls.js';
import pushRoutes from './routes/push.js';
import groupRoutes from './routes/groups.js';
import featureRoutes from './routes/features.js';
import stickerRoutes from './routes/stickers.js';
import botRoutes from './routes/bots.js';
import forumRoutes from './routes/forums.js';
import secretRoutes from './routes/secret.js';
import groupCallRoutes from './routes/groupcalls.js';
import premiumRoutes from './routes/premium.js';
import adminRoutes from './routes/admin.js';
import { setupBots } from './bots.js';
import { createStorage } from './storage.js';
import { setupCalls } from './calls.js';
import { createPush } from './push.js';

export async function buildApp({ pool = createPool(), logger = true } = {}) {
  const app = Fastify({ logger, trustProxy: config.trustProxy, bodyLimit: 1024 * 1024 });
  app.decorate('pool', pool);

  await app.register(cors, { origin: config.corsOrigins.length ? config.corsOrigins : false, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  // Réponses d'erreur uniformes : {"error":{"code","message"}}. Les détails internes ne sortent jamais.
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    if (err.validation) return reply.code(400).send({ error: { code: 'invalid_request', message: err.message } });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: err.code || 'bad_request', message: err.message } });
    req.log.error(err);
    return reply.code(500).send({ error: { code: 'internal', message: 'Erreur du serveur' } });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'Introuvable' } }));

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
  });

  // Vérifie le jeton « Bearer » et retrouve la personne et l'appareil
  const lastTouch = new Map();
  app.decorate('authenticateToken', async (token) => {
    if (typeof token !== 'string' || !token.startsWith('sx_') || token.length > 100) return null;
    const r = await pool.query(
      `SELECT s.id AS sid, u.id, u.first_name FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())
          AND u.banned_at IS NULL AND u.deleted_at IS NULL`, [sha256(token)]);
    if (!r.rowCount) return null;
    const row = r.rows[0];
    const now = Date.now();
    if ((lastTouch.get(row.sid) || 0) < now - 60_000) {                    // au plus une mise à jour par minute
      lastTouch.set(row.sid, now);
      pool.query('UPDATE sessions SET last_active_at = now() WHERE id = $1', [row.sid]).catch(() => {});
    }
    return { session: { id: row.sid }, user: { id: row.id, first_name: row.first_name } };
  });
  app.decorate('auth', async (req) => {
    const h = req.headers.authorization || '';
    const a = await app.authenticateToken(h.startsWith('Bearer ') ? h.slice(7) : '');
    if (!a) throw unauthorized();
    req.user = a.user; req.session = a.session;
  });

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  const storage = createStorage(pool);
  app.decorate('storeMedia', storage.storeMedia);

  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(chatRoutes);
  await app.register(walletRoutes);
  await app.register(mediaRoutes);
  await app.register(storyRoutes);
  await app.register(callRoutes);
  await app.register(pushRoutes);
  await app.register(groupRoutes);
  await app.register(featureRoutes);
  await app.register(stickerRoutes);
  await app.register(botRoutes);
  await app.register(forumRoutes);
  await app.register(secretRoutes);
  await app.register(groupCallRoutes);
  await app.register(premiumRoutes);
  await app.register(adminRoutes);

  const push = createPush({ pool, log: app.log });
  app.decorate('push', push);
  const realtime = setupRealtime(app, pool);
  realtime.onEvent((ev, message, online) => (ev.type === 'new_message' ? push.notifyMessage(ev, message, online) : undefined));
  app.decorate('bots', setupBots(app, pool, realtime));
  const callSvc = setupCalls(app, pool, realtime);
  app.addHook('onClose', async () => { callSvc.stop(); app.bots.stop(); await realtime.stop(); await pool.end().catch(() => {}); });
  app.decorate('realtime', realtime);
  return app;
}
