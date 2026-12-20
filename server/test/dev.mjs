// Mode démonstration : base de test en mémoire + serveur SOCIAX (port 8080) + site compilé (port 5173).
// Lancer :  node test/dev.mjs      (après « npm run build » dans le dossier web). Les données disparaissent à l'arrêt.
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const db = new PGlite();
await db.exec(fs.readFileSync(path.resolve(here, '../../sociax-database.sql'), 'utf8'));
await new PGLiteSocketServer({ db, port: 55433, host: '127.0.0.1' }).start();
Object.assign(process.env, {
  DATABASE_URL: 'postgresql://postgres@127.0.0.1:55433/postgres?sslmode=disable', DB_POOL_MAX: '1', REALTIME: 'poll',
  DEV_RETURN_CODE: '1', SMS_DRIVER: 'console', CORS_ORIGINS: 'http://localhost:5173', PORT: '8080',
  STORAGE_DIR: fs.mkdtempSync(path.join(process.env.TEMP || '.', 'sociax-dev-')), STUN_URLS: 'stun:stun.l.google.com:19302',
});
const { buildApp } = await import('../src/app.js');
const app = await buildApp({ logger: false });
await app.realtime.start();
const { seedOfficialStickers } = await import('../src/sticker-seed.js');
await seedOfficialStickers(app.pool, app.storeMedia);
// Démo : le compte +22890123456 (Ama) est membre de l'équipe et reçoit 2000 UX dès qu'il existe
setInterval(async () => { try { await app.pool.query("UPDATE users SET is_staff = true WHERE phone_e164 = '+22890123456' AND NOT is_staff"); const u = await app.pool.query("SELECT id FROM users WHERE phone_e164 = '+22890123456'"); if (u.rowCount) await app.pool.query("SELECT ux_apply($1, 2000, 'bonus', 'demo-credit')", [u.rows[0].id]); } catch {} }, 2000).unref();
await app.listen({ port: 8080, host: '127.0.0.1' });

const dist = path.resolve(here, '../../web/dist');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x').pathname;
  if (url === '/config.js') { res.setHeader('content-type', 'text/javascript'); return res.end('window.SOCIAX_CONFIG={apiUrl:"http://localhost:8080"};'); }
  let f = path.join(dist, url);
  if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(dist, 'index.html');
  res.setHeader('content-type', types[path.extname(f)] || 'application/octet-stream');
  fs.createReadStream(f).pipe(res);
}).listen(5173, '127.0.0.1');
console.log('SOCIAX prêt : site http://localhost:5173  ·  serveur http://localhost:8080');
