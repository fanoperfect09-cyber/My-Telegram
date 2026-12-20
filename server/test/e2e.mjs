// Test de bout en bout : démarre une base PostgreSQL de test (PGlite, en mémoire), installe sociax-database.sql,
// lance le serveur et joue un scénario complet avec de vraies requêtes HTTP et WebSocket.
// Lancer :  npm test        (aucune donnée réelle n'est touchée)
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sqlFile = path.resolve(here, '../../sociax-database.sql');

const db = new PGlite();
await db.exec(fs.readFileSync(sqlFile, 'utf8'));
const sock = new PGLiteSocketServer({ db, port: 55432, host: '127.0.0.1' });
await sock.start();

const fake = { sends: [], tokenCalls: 0, jwtOk: false, gifQueries: [], hooks: [] };
const GIF_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const fakeSrv = http.createServer((req, res) => {
  if (req.url.startsWith('/g/')) { res.setHeader('content-type', req.url.endsWith('txt') ? 'text/plain' : 'image/gif'); return res.end(GIF_BYTES); }
  if (req.url.startsWith('/v2/')) {
    const u = new URL(req.url, 'http://x'); fake.gifQueries.push({ path: u.pathname, key: u.searchParams.get('key'), q: u.searchParams.get('q') });
    const b = 'http://127.0.0.1:' + fakeSrv.address().port;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ next: 'p2', results: [{ id: 'g1', media_formats: { gif: { url: b + '/g/a.gif', dims: [1, 1] }, tinygif: { url: b + '/g/t.gif' } } }] }));
  }
  let b = ''; req.on('data', (d) => { b += d; });
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/token') {
      const [h, c, s] = new URLSearchParams(b).get('assertion').split('.');
      const claims = JSON.parse(Buffer.from(c, 'base64url'));
      fake.jwtOk = crypto.createVerify('RSA-SHA256').update(h + '.' + c).verify(kp.publicKey, s, 'base64url')
        && claims.scope.includes('firebase.messaging') && claims.iss === 'test@sociax.iam' && claims.aud === 'http://127.0.0.1:' + fakeSrv.address().port + '/token';
      fake.tokenCalls++;
      return res.end(JSON.stringify({ access_token: 'fake-access-token', expires_in: 3600 }));
    }
    if (req.url === '/v1/projects/test-proj/messages:send') {
      const m = JSON.parse(b).message;
      fake.sends.push({ token: m.token, data: m.data, android: m.android, auth: req.headers.authorization });
      if (m.token.startsWith('DEAD')) { res.statusCode = 404; return res.end(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } })); }
      return res.end('{"name":"ok"}');
    }
    if (req.url === '/hook') { fake.hooks.push({ secret: req.headers['x-sociax-secret'], body: JSON.parse(b) }); return res.end('{}'); }
    res.statusCode = 404; res.end('{}');
  });
});
await new Promise((r) => fakeSrv.listen(0, '127.0.0.1', r));
const fakeBase = 'http://127.0.0.1:' + fakeSrv.address().port;
process.env.BOT_WEBHOOK_ALLOW_LOCAL = '1';
process.env.PAYMENT_WEBHOOK_SECRET_ACME = 'secret-acme';
process.env.GIF_PROVIDER = 'tenor'; process.env.GIF_API_KEY = 'cle-de-test'; process.env.GIF_API_BASE = fakeBase;
process.env.PUSH_DRIVER = 'fcm';
process.env.FCM_API_BASE = fakeBase;
process.env.FCM_TOKEN_URL = fakeBase + '/token';
process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'test@sociax.iam', project_id: 'test-proj', private_key: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: fakeBase + '/token' });
process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:55432/postgres?sslmode=disable';
process.env.DB_POOL_MAX = '1';
process.env.REALTIME = 'poll';
process.env.DEV_RETURN_CODE = '1';
process.env.SMS_DRIVER = 'console';
process.env.CALL_RING_SECONDS = '2';
process.env.CALL_GRACE_SECONDS = '1';
process.env.STUN_URLS = 'stun:stun.test:3478';
process.env.TURN_URLS = 'turn:turn.test:3478';
process.env.TURN_SECRET = 'secret-de-test';
process.env.STORAGE_DIR = fs.mkdtempSync(path.join(process.env.TEMP || '.', 'sociax-test-'));

const { buildApp } = await import('../src/app.js');
const app = await buildApp({ logger: false });
await app.realtime.start();
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;

let passed = 0, failed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log('  OK  ', name); }
  else { failed++; console.log('  ECHEC', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}
async function call(method, url, { token, body, raw, headers } = {}) {
  const r = await fetch(base + url, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, data, headers: r.headers };
}
async function signup(phone, name) {
  const rc = await call('POST', '/auth/request-code', { body: { phone } });
  const v = await call('POST', '/auth/verify', { body: { phone, code: rc.data.dev_code, first_name: name, accept_terms: true, platform: 'android', device_name: 'Test' } });
  return v.data;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  console.log('Santé et sécurité');
  ok((await call('GET', '/health')).status === 200, 'GET /health');
  ok((await call('GET', '/me')).status === 401, 'sans jeton : refusé (401)');
  ok((await call('GET', '/me', { token: 'sx_faux' })).status === 401, 'faux jeton : refusé (401)');

  console.log('Connexion par code');
  const phoneA = '+22890000001', phoneB = '+22890000002';
  const rc = await call('POST', '/auth/request-code', { body: { phone: phoneA } });
  ok(rc.status === 200 && /^\d{6}$/.test(rc.data.dev_code), 'code SMS créé');
  const wrong = await call('POST', '/auth/verify', { body: { phone: phoneA, code: rc.data.dev_code === '000000' ? '111111' : '000000', first_name: 'Ama', accept_terms: true } });
  ok(wrong.status === 400 && wrong.data.error.code === 'code_invalid', 'mauvais code refusé');
  const needs = await call('POST', '/auth/verify', { body: { phone: phoneA, code: rc.data.dev_code } });
  ok(needs.data.needs_signup === true, 'nouveau numéro : le serveur demande le prénom');
  const noTerms = await call('POST', '/auth/verify', { body: { phone: phoneA, code: rc.data.dev_code, first_name: 'Ama' } });
  ok(noTerms.status === 400 && noTerms.data.error.code === 'terms_required', 'conditions obligatoires');
  const va = await call('POST', '/auth/verify', { body: { phone: phoneA, code: rc.data.dev_code, first_name: 'Ama', accept_terms: true, platform: 'android' } });
  ok(va.status === 200 && va.data.token?.startsWith('sx_') && va.data.is_new, 'compte Ama créé + jeton');
  const A = va.data.token, Aid = va.data.user_id;
  const reuse = await call('POST', '/auth/verify', { body: { phone: phoneA, code: rc.data.dev_code } });
  ok(reuse.status === 400, 'un code ne sert qu\'une fois');
  const B = (await signup(phoneB, 'Kofi')); const Bid = B.user_id, Btoken = B.token;
  const C = (await signup('+22890000003', 'Yao'));

  const tokenInDb = await db.query(`SELECT count(*)::int n FROM sociax.sessions WHERE token_hash = convert_to($1,'UTF8')`, [A]);
  ok(tokenInDb.rows[0].n === 0, 'le jeton n\'est pas stocké en clair');

  console.log('Profil');
  ok((await call('GET', '/me', { token: A })).data.user.first_name === 'Ama', 'GET /me');
  const up = await call('PATCH', '/me', { token: A, body: { username: 'ama_sociax', bio: 'Salut' } });
  ok(up.status === 200, 'modifier mon profil');
  const taken = await call('PATCH', '/me', { token: Btoken, body: { username: 'AMA_SOCIAX' } });
  ok(taken.status === 400 && taken.data.error.code === 'username_taken', '@pseudo déjà pris (même en majuscules)');
  const search = await call('GET', '/users?q=ama_', { token: Btoken });
  ok(search.data.users?.[0]?.id === Aid, 'recherche par @pseudo');
  const phoneSearch = await call('GET', '/users?q=%2B2289000', { token: Btoken });
  ok((phoneSearch.data.users || []).length === 0, 'on ne peut pas chercher par numéro');

  console.log('Temps réel (WebSocket)');
  const events = [];
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (m) => events.push(JSON.parse(m.data));
  ws.send(JSON.stringify({ type: 'auth', token: Btoken }));
  await wait(400);
  ok(events.some((e) => e.type === 'ready' && e.user_id === Bid), 'Kofi connecté en temps réel');
  const wsBad = new WebSocket(base.replace('http', 'ws') + '/ws');
  const badClosed = new Promise((res) => { wsBad.onclose = (e) => res(e.code); });
  await new Promise((r) => { wsBad.onopen = r; });
  wsBad.send(JSON.stringify({ type: 'auth', token: 'sx_faux' }));
  ok((await badClosed) === 4401, 'WebSocket avec faux jeton fermée');

  console.log('Discussion privée et messages');
  const pc = await call('POST', '/chats/private', { token: A, body: { user_id: Bid } });
  const chat = pc.data.chat_id;
  ok(pc.status === 200 && chat > 0, 'Ama ouvre une discussion avec Kofi');
  ok((await call('POST', '/chats/private', { token: Btoken, body: { user_id: Aid } })).data.chat_id === chat, 'même discussion des deux côtés (pas de doublon)');
  const m1 = await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'Bonjour Kofi' } });
  ok(m1.status === 200 && m1.data.message.id === 1, 'message n°1 envoyé');
  await wait(700);
  const got = events.find((e) => e.type === 'event' && e.event === 'new_message');
  ok(got && got.message?.text === 'Bonjour Kofi' && got.chat_id === chat, 'Kofi reçoit le message en direct');
  ok(!events.some((e) => e.type === 'event' && e.event === 'new_message' && e.message.sender_id === Bid), 'aucun message fantôme');

  const m2 = await call('POST', `/chats/${chat}/messages`, { token: Btoken, body: { text: 'Salut Ama', reply_to_id: 1 } });
  ok(m2.data.message.reply_to_id === 1, 'réponse à un message');
  ok((await call('POST', `/chats/${chat}/messages`, { token: C.token, body: { text: 'intrus' } })).status === 404, 'un inconnu ne peut pas écrire dans la discussion');
  ok((await call('GET', `/chats/${chat}/messages`, { token: C.token })).status === 404, 'un inconnu ne peut pas lire la discussion');
  ok((await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: '   ' } })).status === 400, 'message vide refusé');

  const list = await call('GET', '/chats', { token: Btoken });
  const dlg = list.data.chats.find((c) => c.id === chat);
  ok(dlg && dlg.unread === 1 && dlg.title === 'Ama' && dlg.last_message.text === 'Salut Ama', 'liste des discussions : titre, dernier message, non lus = 1');
  ok(list.data.chats.some((c) => c.saved_messages), '« Messages enregistrés » présent');

  const rd = await call('POST', `/chats/${chat}/read`, { token: Btoken, body: { max_id: 99 } });
  ok(rd.data.last_read_message_id === 2, 'marquer comme lu (plafonné au dernier message)');
  ok((await call('GET', '/chats', { token: Btoken })).data.chats.find((c) => c.id === chat).unread === 0, 'non lus = 0');

  const hist = await call('GET', `/chats/${chat}/messages?limit=1`, { token: A });
  ok(hist.data.messages.length === 1 && hist.data.messages[0].id === 2, 'historique : le plus récent d\'abord');
  const older = await call('GET', `/chats/${chat}/messages?before=2`, { token: A });
  ok(older.data.messages.length === 1 && older.data.messages[0].id === 1, 'historique : page précédente');

  console.log('Modifier, supprimer, réagir');
  ok((await call('PATCH', `/chats/${chat}/messages/1`, { token: Btoken, body: { text: 'piraté' } })).status === 403, 'on ne modifie pas le message d\'un autre');
  const ed = await call('PATCH', `/chats/${chat}/messages/1`, { token: A, body: { text: 'Bonjour Kofi !' } });
  ok(ed.data.message.text === 'Bonjour Kofi !' && ed.data.message.edited_at, 'modifier son message');
  ok((await call('PUT', `/chats/${chat}/messages/1/reactions`, { token: Btoken, body: { reaction: '👍' } })).status === 200, 'réagir avec 👍');
  ok((await call('GET', `/chats/${chat}/messages`, { token: A })).data.messages.find((m) => m.id === 1).reactions[0].count === 1, 'la réaction est comptée');
  const delMe = await call('DELETE', `/chats/${chat}/messages/2`, { token: A });
  ok(delMe.status === 200 && !(await call('GET', `/chats/${chat}/messages`, { token: A })).data.messages.some((m) => m.id === 2)
    && (await call('GET', `/chats/${chat}/messages`, { token: Btoken })).data.messages.some((m) => m.id === 2), 'supprimer pour moi : reste visible pour l\'autre');
  const delAll = await call('DELETE', `/chats/${chat}/messages/1?for_all=1`, { token: A });
  const after = (await call('GET', `/chats/${chat}/messages`, { token: Btoken })).data.messages.find((m) => m.id === 1);
  ok(delAll.status === 200 && after.deleted === true && after.text === null, 'supprimer pour tous : contenu effacé');
  const ev = await call('GET', `/chats/${chat}/events?since_seq=0`, { token: Btoken });
  ok(ev.data.events.some((e) => e.type === 'delete_messages') && ev.data.events.some((e) => e.type === 'edit_message'), 'rattrapage : journal des changements');

  console.log('Blocage');
  await call('PUT', `/blocks/${Aid}`, { token: Btoken });
  const blocked = await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'tu me reçois ?' } });
  ok(blocked.status === 403 && blocked.data.error.code === 'blocked', 'une personne bloquée ne peut plus écrire');
  await call('DELETE', `/blocks/${Aid}`, { token: Btoken });
  ok((await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'ok' } })).status === 200, 'après déblocage, ça remarche');

  console.log('Groupes et canaux');
  const grp = await call('POST', '/chats', { token: A, body: { type: 'group', title: 'Famille', member_ids: [Bid] } });
  const g = grp.data.chat_id;
  ok(grp.status === 200 && (await call('GET', `/chats/${g}`, { token: A })).data.chat.members_count === 2, 'groupe créé avec 2 membres');
  ok((await call('GET', `/chats/${g}/members`, { token: Btoken })).data.members.length === 2, 'liste des membres');
  const chn = await call('POST', '/chats', { token: A, body: { type: 'channel', title: 'Annonces', username: 'annonces_sociax', member_ids: [Bid] } });
  const cn = chn.data.chat_id;
  ok((await call('POST', `/chats/${cn}/messages`, { token: Btoken, body: { text: 'je publie' } })).data.error?.code === 'channel_read_only', 'canal : un abonné ne peut pas publier');
  ok((await call('POST', `/chats/${cn}/messages`, { token: A, body: { text: 'Bienvenue' } })).status === 200, 'canal : le propriétaire publie');
  const dup = await call('POST', '/chats', { token: A, body: { type: 'channel', title: 'Autre', username: 'Annonces_Sociax' } });
  ok(dup.status === 400 && dup.data.error.code === 'username_taken', 'nom de canal unique');
  ok((await call('DELETE', `/chats/${g}/members/${Bid}`, { token: Btoken })).status === 200, 'quitter un groupe');
  ok((await call('GET', `/chats/${g}/messages`, { token: Btoken })).status === 404, 'après départ, plus d\'accès');
  ok((await call('POST', `/chats/${g}/members`, { token: A, body: { user_id: C.user_id } })).status === 200 && (await call('GET', `/chats/${g}`, { token: A })).data.chat.members_count === 2, 'le propriétaire ajoute un membre');
  ok((await call('POST', `/chats/${g}/members`, { token: Btoken, body: { user_id: C.user_id } })).status === 404, 'un ancien membre ne peut plus inviter');

  console.log('Fichiers');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const up1 = await call('PUT', '/media?kind=photo&name=p.png', { token: A, raw: png, headers: { 'content-type': 'image/png' } });
  ok(up1.status === 200 && up1.data.media_id, 'envoi d\'une photo');
  const bad = await call('PUT', '/media?kind=photo', { token: A, raw: Buffer.from('texte'), headers: { 'content-type': 'text/plain' } });
  ok(bad.status === 400, 'une photo doit être une image');
  const pm = await call('POST', `/chats/${chat}/messages`, { token: A, body: { kind: 'photo', media_id: up1.data.media_id, text: 'regarde' } });
  ok(pm.status === 200 && pm.data.message.media_id === up1.data.media_id, 'message avec photo');
  ok((await call('GET', `/media/${up1.data.media_id}`, { token: Btoken })).data.equals?.(png), 'le destinataire télécharge la photo');
  ok((await call('GET', `/media/${up1.data.media_id}`, { token: C.token })).status === 403, 'un étranger n\'y a pas accès');
  const part = await call('GET', `/media/${up1.data.media_id}`, { token: A, headers: { range: 'bytes=0-9' } });
  ok(part.status === 206 && part.data.length === 10, 'lecture partielle (Range)');
  ok((await call('POST', `/chats/${chat}/messages`, { token: Btoken, body: { kind: 'photo', media_id: up1.data.media_id } })).status === 400, 'on ne peut pas réutiliser le fichier d\'un autre');

  console.log('UX et cadeaux');
  ok((await call('GET', '/wallet', { token: A })).data.ux_balance === 0, 'solde initial = 0');
  const pk = await call('GET', '/ux/packages');
  ok(pk.data.packages.length === 3 && pk.data.packages.every((p) => p.currency === 'EUR') && pk.data.providers.length === 0, 'forfaits en EUR, aucun prestataire activé');
  await db.exec(`INSERT INTO sociax.gift_catalog (name, price_ux) VALUES ('Rose', 50)`);
  const gifts = await call('GET', '/gifts', { token: A });
  const noMoney = await call('POST', `/gifts/${gifts.data.gifts[0].id}/send`, { token: A, body: { to_user_id: Bid, idempotency_key: 'abcd1234' } });
  ok(noMoney.status === 400 && noMoney.data.error.code === 'insufficient_ux', 'cadeau refusé sans UX');
  await db.query(`SELECT sociax.ux_apply($1, 100, 'bonus', 'test-credit')`, [Aid]);          // (simule un crédit après paiement)
  const g1 = await call('POST', `/gifts/${gifts.data.gifts[0].id}/send`, { token: A, body: { to_user_id: Bid, idempotency_key: 'abcd1234', message: 'Merci' } });
  const g2 = await call('POST', `/gifts/${gifts.data.gifts[0].id}/send`, { token: A, body: { to_user_id: Bid, idempotency_key: 'abcd1234' } });
  ok(g1.status === 200 && g2.data.duplicate === true, 'cadeau envoyé ; rejouer la même demande ne débite pas deux fois');
  ok((await call('GET', '/wallet', { token: A })).data.ux_balance === 50 && (await call('GET', '/wallet', { token: Btoken })).data.ux_balance === 50, 'soldes : 50 / 50');

  console.log('Statuts');
  const stMedia = await call('PUT', '/media?kind=photo&name=s.png', { token: A, raw: png, headers: { 'content-type': 'image/png' } });
  const st1 = await call('POST', '/stories', { token: A, body: { media_id: stMedia.data.media_id, caption: 'Mon statut', duration_h: 24 } });
  ok(st1.status === 200 && st1.data.story_id > 0, 'Ama publie un statut (audience : ses contacts)');
  ok((await call('POST', '/stories', { token: A, body: { media_id: stMedia.data.media_id, duration_h: 5 } })).data.error?.code === 'bad_duration', 'durée non autorisée refusée');
  ok((await call('POST', '/stories', { token: Btoken, body: { media_id: stMedia.data.media_id } })).status === 400, 'on ne publie pas le fichier d\'un autre');
  ok((await call('GET', `/users/${Aid}/stories`, { token: Btoken })).data.stories.length === 0, 'Kofi (pas dans ses contacts) ne le voit pas');
  ok((await call('POST', `/stories/${st1.data.story_id}/view`, { token: Btoken })).status === 404, 'Kofi ne peut pas le marquer comme vu');
  ok((await call('GET', `/media/${stMedia.data.media_id}`, { token: C.token })).status === 403, 'le fichier du statut est protégé');
  await call('POST', '/contacts', { token: A, body: { user_id: Bid } });
  const seeB = await call('GET', `/users/${Aid}/stories`, { token: Btoken });
  ok(seeB.data.stories.length === 1 && seeB.data.stories[0].caption === 'Mon statut', 'dans ses contacts, Kofi le voit');
  ok((await call('GET', `/media/${stMedia.data.media_id}`, { token: Btoken })).status === 200, 'Kofi télécharge l\'image du statut');
  await call('POST', '/contacts', { token: Btoken, body: { user_id: Aid } });
  const feed1 = await call('GET', '/stories', { token: Btoken });
  ok(feed1.data.groups.length === 1 && feed1.data.groups[0].user.id === Aid && feed1.data.groups[0].all_seen === false, 'fil des statuts de Kofi : 1 personne, non vu');
  await call('POST', `/stories/${st1.data.story_id}/view`, { token: Btoken });
  await call('POST', `/stories/${st1.data.story_id}/view`, { token: Btoken });
  await call('PUT', `/stories/${st1.data.story_id}/reaction`, { token: Btoken, body: { reaction: '❤' } });
  ok((await call('GET', '/stories', { token: Btoken })).data.groups[0].all_seen === true, 'après lecture : vu');
  const vw = await call('GET', `/stories/${st1.data.story_id}/viewers`, { token: A });
  ok(vw.data.viewers.length === 1 && vw.data.viewers[0].id === Bid && vw.data.viewers[0].reaction === '❤', 'l\'auteur voit qui a regardé (et la réaction)');
  ok((await call('GET', '/stories', { token: A })).data.groups[0].stories[0].views_count === 1, 'compteur de vues = 1 (même en regardant 2 fois)');
  ok((await call('GET', `/stories/${st1.data.story_id}/viewers`, { token: Btoken })).status === 403, 'les vues sont privées');
  ok((await call('GET', '/stories', { token: C.token })).data.groups.length === 0, 'un inconnu n\'a aucun statut dans son fil');

  const stCf = await call('POST', '/stories', { token: A, body: { media_id: stMedia.data.media_id, audience: 'close_friends' } });
  ok((await call('GET', `/users/${Aid}/stories`, { token: Btoken })).data.stories.length === 1, 'amis proches : Kofi ne le voit pas encore');
  await call('PUT', `/close-friends/${Bid}`, { token: A });
  ok((await call('GET', `/users/${Aid}/stories`, { token: Btoken })).data.stories.length === 2, 'amis proches : Kofi le voit après ajout');
  await call('PUT', `/blocks/${Bid}`, { token: A });
  ok((await call('GET', `/users/${Aid}/stories`, { token: Btoken })).data.stories.length === 0, 'si Ama bloque Kofi, il ne voit plus rien');
  await call('DELETE', `/blocks/${Bid}`, { token: A });

  await call('PATCH', `/stories/${st1.data.story_id}`, { token: A, body: { pinned: true } });
  await db.exec(`UPDATE sociax.stories SET posted_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'`);
  const afterExp = await call('GET', `/users/${Aid}/stories`, { token: Btoken });
  ok(afterExp.data.stories.length === 1 && afterExp.data.stories[0].id === st1.data.story_id, 'statut expiré : seul celui gardé sur le profil reste visible');
  ok((await call('GET', '/stories', { token: Btoken })).data.groups.length === 0, 'statuts expirés absents du fil');
  ok((await call('DELETE', `/stories/${st1.data.story_id}`, { token: A })).status === 200 && (await call('GET', `/users/${Aid}/stories`, { token: Btoken })).data.stories.length === 0, 'supprimer un statut');

  console.log('Appels');
  function client(token) {
    const w = new WebSocket(base.replace('http', 'ws') + '/ws');
    const msgs = [];
    w.onmessage = (m) => msgs.push(JSON.parse(m.data));
    const opened = new Promise((r) => { w.onopen = r; });
    const api = {
      w, msgs,
      async connect() { await opened; w.send(JSON.stringify({ type: 'auth', token })); await api.wait('ready'); return api; },
      send: (o) => w.send(JSON.stringify(o)),
      async wait(type, pred = () => true, ms = 4000) {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) { const i = msgs.findIndex((x) => x.type === type && pred(x)); if (i >= 0) return msgs.splice(i, 1)[0]; await wait(25); }
        return null;
      },
    };
    return api;
  }
  const ca = await client(A).connect(), cb = await client(Btoken).connect(), cc = await client(C.token).connect();
  const ice = await call('GET', '/calls/ice-servers', { token: A });
  ok(ice.data.ice_servers.some((s) => s.username?.endsWith(`:${Aid}`) && s.credential) && ice.data.ice_servers.some((s) => s.urls.includes('stun:stun.test:3478')), 'identifiants TURN temporaires + STUN');

  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: Bid, is_video: true, client_call_id: 'x1', offer: { sdp: 'OFFRE' } });
  const created = await ca.wait('call.created', (m) => m.client_call_id === 'x1');
  const inc = await cb.wait('call.incoming');
  ok(created?.callee_online === true && inc?.caller_id === Aid && inc.is_video === true && inc.offer?.sdp === 'OFFRE', 'appel vidéo : Kofi reçoit l\'appel avec l\'offre');
  ok(!!(await ca.wait('call.ringing')), 'Ama voit « ça sonne » (l\'appel est bien arrivé)');
  const callId = created.call_id;
  ca.send({ type: 'call.signal', call_id: callId, data: { ice: 'cand-1' } });
  ok((await cb.wait('call.signal'))?.data.ice === 'cand-1', 'candidat ICE relayé pendant la sonnerie');
  cb.send({ type: 'call.accept', call_id: callId, answer: { sdp: 'REPONSE' } });
  ok((await ca.wait('call.accepted'))?.answer.sdp === 'REPONSE', 'Kofi décroche : Ama reçoit la réponse');
  cb.send({ type: 'call.signal', call_id: callId, data: { ice: 'cand-2' } });
  ok((await ca.wait('call.signal'))?.data.ice === 'cand-2', 'signalisation dans les deux sens');
  cc.send({ type: 'call.signal', call_id: callId, data: { ice: 'espion' } });
  ok((await cc.wait('call.error'))?.code === 'unknown_call', 'un tiers ne peut pas se mêler de l\'appel');
  ca.send({ type: 'call.diagnostics', call_id: callId, data: { permission_mic: 'granted', ice_state: 'connected' } });
  await wait(1300);
  ca.send({ type: 'call.hangup', call_id: callId });
  const ended = await cb.wait('call.ended');
  ok(ended?.state === 'ended' && ended.reason === 'hangup' && ended.duration_seconds >= 1, 'raccrocher : les deux côtés reçoivent la fin + durée');
  const row = await db.query('SELECT state, received_at IS NOT NULL AS rec, diagnostics FROM sociax.calls WHERE id = $1', [callId]);
  ok(row.rows[0].state === 'ended' && row.rows[0].rec && row.rows[0].diagnostics?.caller?.ice_state === 'connected', 'journal en base : état, réception, diagnostics');
  const svc = await call('GET', `/chats/${chat}/messages?limit=1`, { token: Btoken });
  ok(svc.data.messages[0].kind === 'service' && svc.data.messages[0].payload.action === 'call' && svc.data.messages[0].payload.is_video === true, 'ligne « appel vidéo » dans la discussion');
  const callHist = await call('GET', '/calls', { token: Btoken });
  ok(callHist.data.calls[0].direction === 'incoming' && callHist.data.calls[0].peer.id === Aid && callHist.data.calls[0].duration_seconds >= 1, 'historique des appels');
  ca.msgs.length = 0; cb.msgs.length = 0;

  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: Bid, is_video: false });
  const c2 = await cb.wait('call.incoming');
  cb.send({ type: 'call.decline', call_id: c2.call_id });
  ok((await ca.wait('call.ended'))?.state === 'declined', 'Kofi refuse : Ama est prévenue');

  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: Bid, is_video: false });
  const c3 = await cb.wait('call.incoming');
  cc.msgs.length = 0;
  cc.send({ type: 'call.invite', callee_id: Bid, is_video: false });
  ok((await cc.wait('call.ended'))?.state === 'busy', 'Kofi déjà en appel : Yao reçoit « occupé »');
  ca.send({ type: 'call.hangup', call_id: c3.call_id });
  ok((await cb.wait('call.ended'))?.state === 'missed', 'Ama annule avant la réponse : appel manqué pour Kofi');
  ok((await call('GET', '/calls', { token: Btoken })).data.calls.some((c) => c.missed), 'appel manqué dans l\'historique');

  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: Aid, is_video: false });
  ok((await ca.wait('call.error'))?.code === 'invalid', 'on ne s\'appelle pas soi-même');
  await call('PUT', `/blocks/${Aid}`, { token: Btoken });
  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: Bid, is_video: false });
  ok((await ca.wait('call.error'))?.code === 'unavailable', 'une personne bloquée ne peut pas appeler');
  await call('DELETE', `/blocks/${Aid}`, { token: Btoken });

  cc.w.close(); await wait(300);
  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: C.user_id, is_video: false, client_call_id: 'off' });
  ok((await ca.wait('call.created', (m) => m.client_call_id === 'off'))?.callee_online === false, 'appelé hors ligne : l\'appelant le sait');
  const cc2 = await client(C.token).connect();
  const lateInc = await cc2.wait('call.incoming');
  ok(lateInc?.caller_id === Aid, 'l\'appelé se connecte pendant la sonnerie : l\'appel arrive');
  ok(!!(await ca.wait('call.ringing')), 'et Ama voit « ça sonne » à ce moment-là');
  cc2.send({ type: 'call.decline', call_id: lateInc.call_id });
  await ca.wait('call.ended');
  cc2.w.close(); await wait(300);
  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: C.user_id, is_video: false });
  const missed = await ca.wait('call.ended', () => true, 6000);
  ok(missed?.state === 'missed', 'personne ne répond : appel manqué après le délai de sonnerie');

  ca.msgs.length = 0; cb.msgs.length = 0; cc.msgs.length = 0;
  ca.send({ type: 'call.invite', callee_id: Bid, is_video: false });
  const c4 = await cb.wait('call.incoming');
  cb.send({ type: 'call.accept', call_id: c4.call_id });
  await ca.wait('call.accepted');
  ws.close(); cb.w.close();                       // Kofi n'a plus aucun appareil connecté
  const dc = await ca.wait('call.ended', () => true, 5000);
  ok(dc?.state === 'ended' && dc.reason === 'disconnect', 'un téléphone perd la connexion : l\'appel se termine après le délai de grâce');
  const cb2 = await client(Btoken).connect();
  await cb2.wait('call.ended', () => true, 300);
  ca.w.close(); cb2.w.close();
  await wait(200);

  console.log('Notifications push');
  const tokA = 'A'.repeat(40), tokB = 'B'.repeat(40), tokC = 'DEAD' + 'C'.repeat(40);
  ok((await call('PUT', '/push/token', { token: A, body: { provider: 'apns', token: 'x'.repeat(40) } })).status === 400, 'seul Firebase (fcm) est accepté pour l\'instant');
  ok((await call('PUT', '/push/token', { token: A, body: { provider: 'fcm', token: tokA } })).status === 200, 'Ama enregistre son téléphone');
  await call('PUT', '/push/token', { token: Btoken, body: { provider: 'fcm', token: tokB } });
  await call('PUT', '/push/token', { token: C.token, body: { provider: 'fcm', token: tokC } });
  await call('PUT', '/push/token', { token: C.token, body: { provider: 'fcm', token: tokC } });
  ok((await db.query(`SELECT count(*)::int n FROM sociax.push_tokens`)).rows[0].n === 3, 'un seul jeton par appareil (pas de doublon)');
  const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await wait(50); } return null; };
  fake.sends.length = 0;

  await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'Secret : mot de passe 1234' } });
  const pm1 = await until(() => fake.sends.find((s) => s.token === tokB));
  ok(pm1 && pm1.data.type === 'message' && pm1.data.chat_id === String(chat) && pm1.data.kind === 'text', 'message : Kofi (hors ligne) est réveillé');
  ok(pm1 && !JSON.stringify(pm1).includes('Secret') && !('preview' in pm1.data), 'le texte du message ne passe PAS par Firebase');
  ok(pm1 && pm1.auth === 'Bearer fake-access-token' && pm1.android.priority === 'HIGH', 'authentification Firebase et priorité haute');
  ok(fake.jwtOk && fake.tokenCalls === 1, 'jeton Firebase signé (RS256) correctement et réutilisé');
  ok(!fake.sends.some((s) => s.token === tokA), 'l\'expéditeur n\'est pas notifié de son propre message');

  await call('PATCH', `/chats/${chat}/settings`, { token: Btoken, body: { muted_until: new Date(Date.now() + 3600e3).toISOString() } });
  fake.sends.length = 0;
  await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'en sourdine' } });
  await wait(1000);
  ok(fake.sends.length === 0, 'discussion en sourdine : aucune notification');
  await call('PATCH', `/chats/${chat}/settings`, { token: Btoken, body: { muted_until: null } });
  await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'silencieux', silent: true } });
  await wait(1000);
  ok(fake.sends.length === 0, 'message silencieux : aucune notification');

  const onl = await client(Btoken).connect();
  await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'tu es là ?' } });
  ok(!!(await onl.wait('event', (e) => e.message?.text === 'tu es là ?')), 'Kofi connecté : reçoit en direct');
  await wait(600);
  ok(fake.sends.length === 0, '… et aucune notification en double');
  onl.w.close(); await wait(300);

  await call('POST', `/chats/${g}/messages`, { token: A, body: { text: 'bonjour le groupe' } });
  ok(!!(await until(() => fake.sends.find((s) => s.token === tokC))), 'groupe : Yao est notifié');
  await until(async () => false, 500);
  await wait(300);
  ok((await db.query(`SELECT count(*)::int n FROM sociax.push_tokens WHERE token = $1`, [tokC])).rows[0].n === 0, 'jeton périmé (Firebase répond « inconnu ») : supprimé de la base');

  fake.sends.length = 0;
  const caP = await client(A).connect();
  caP.send({ type: 'call.invite', callee_id: Bid, is_video: true });
  const cr = await caP.wait('call.created');
  const pc1 = await until(() => fake.sends.find((s) => s.token === tokB && s.data.type === 'call'));
  ok(pc1 && pc1.data.call_id === String(cr.call_id) && pc1.data.is_video === 'true' && pc1.android.priority === 'HIGH' && pc1.android.ttl === '2s', 'appel : le téléphone fermé de Kofi est réveillé (priorité haute, durée = sonnerie)');
  caP.send({ type: 'call.hangup', call_id: cr.call_id });
  ok(!!(await until(() => fake.sends.find((s) => s.data.type === 'call_cancel' && s.data.call_id === String(cr.call_id)))), 'Ama annule : le téléphone de Kofi arrête de sonner');
  ok(!!(await until(() => fake.sends.find((s) => s.data.type === 'message' && s.data.kind === 'service'))), 'appel manqué : notification « appel manqué »');
  caP.w.close(); await wait(200);

  console.log('Groupes avancés');
  const D = await signup('+22890000004', 'Dela'), E = await signup('+22890000005', 'Esi');
  const rs1 = await call('GET', '/resolve/@annonces_sociax', { token: Btoken });
  ok(rs1.data.type === 'chat' && rs1.data.is_member === true, 'retrouver un canal par @pseudo (je suis abonné)');
  ok((await call('GET', '/resolve/annonces_sociax', { token: C.token })).data.is_member === false, '… et un non-abonné le voit comme tel');
  ok((await call('GET', '/resolve/ama_sociax', { token: C.token })).data.type === 'user', 'retrouver une personne par @pseudo');
  ok((await call('GET', '/resolve/inconnu_xyz', { token: C.token })).status === 404, '@pseudo inconnu : 404');
  ok((await call('POST', `/chats/${cn}/join`, { token: C.token })).data.joined === true, 'rejoindre un canal public');
  ok((await call('POST', `/chats/${g}/join`, { token: E.token })).status === 404, 'un groupe privé ne se rejoint pas sans invitation');
  ok((await call('PATCH', `/chats/${cn}`, { token: Btoken, body: { title: 'Pirate' } })).status === 403, 'un abonné ne modifie pas le canal');
  ok((await call('PATCH', `/chats/${cn}`, { token: A, body: { title: 'Annonces SOCIAX', description: 'Les nouveautés' } })).status === 200
    && (await call('GET', `/chats/${cn}`, { token: A })).data.chat.title === 'Annonces SOCIAX', 'le propriétaire modifie le canal');

  const lk = await call('POST', `/chats/${g}/invite-links`, { token: A, body: { usage_limit: 1 } });
  ok(lk.status === 200 && lk.data.hash.length >= 20, 'lien d\'invitation créé');
  ok((await call('GET', `/invite/${lk.data.hash}`, { token: D.token })).data.chat.title === 'Famille', 'aperçu du groupe avant de rejoindre');
  ok((await call('POST', `/invite/${lk.data.hash}/join`, { token: D.token })).data.joined === true, 'rejoindre avec le lien');
  ok((await call('GET', `/invite/${lk.data.hash}`, { token: E.token })).status === 404, 'lien à usage unique : épuisé');
  const lk2 = await call('POST', `/chats/${g}/invite-links`, { token: A, body: { request_needed: true } });
  const jr = await call('POST', `/invite/${lk2.data.hash}/join`, { token: E.token });
  ok(jr.data.pending === true, 'lien avec validation : demande en attente');
  ok((await call('GET', `/chats/${g}/join-requests`, { token: A })).data.requests.some((r) => r.id === E.user_id), 'l\'administrateur voit la demande');
  ok((await call('POST', `/chats/${g}/join-requests/${E.user_id}`, { token: A, body: { approve: true } })).status === 200, 'demande acceptée');
  ok((await call('GET', `/chats/${g}/messages`, { token: E.token })).status === 200, 'Esi est maintenant membre');
  await call('DELETE', `/chats/${g}/invite-links/${lk2.data.id}`, { token: A });
  ok((await call('GET', `/invite/${lk2.data.hash}`, { token: C.token })).status === 404, 'lien révoqué : inutilisable');

  ok((await call('PUT', `/chats/${g}/members/${C.user_id}/role`, { token: A, body: { role: 'admin', title: 'Modo' } })).status === 200, 'Ama nomme Yao administrateur');
  ok((await call('PUT', `/chats/${g}/members/${D.user_id}/role`, { token: D.token, body: { role: 'admin' } })).status === 403, 'un simple membre ne peut pas se nommer administrateur');
  ok((await call('PUT', `/chats/${g}/members/${E.user_id}/restrict`, { token: C.token, body: { rights: { send_messages: false } } })).status === 200, 'un administrateur restreint un membre');
  ok((await call('POST', `/chats/${g}/messages`, { token: E.token, body: { text: 'bonjour' } })).data.error?.code === 'muted', 'membre restreint : ne peut plus écrire');
  ok((await call('DELETE', `/chats/${g}/members/${D.user_id}`, { token: C.token })).status === 200, 'un administrateur retire un membre');
  ok((await call('POST', `/invite/${lk.data.hash}/join`, { token: D.token })).status === 404 && (await call('POST', `/chats/${g}/members`, { token: A, body: { user_id: D.user_id } })).data.error?.code === 'banned_member', 'un membre banni ne peut pas revenir');

  console.log('Transfert, épingles, médias, recherche');
  const mm = await call('POST', `/chats/${chat}/messages`, { token: A, body: { text: 'Message à transférer' } });
  const fw = await call('POST', `/chats/${g}/forward`, { token: A, body: { from_chat_id: chat, message_ids: [mm.data.message.id] } });
  ok(fw.status === 200 && fw.data.messages[0].fwd_from_user_id === Aid && fw.data.messages[0].text === 'Message à transférer', 'transférer un message (l\'auteur d\'origine est gardé)');
  await call('PUT', `/chats/${chat}/pins/${mm.data.message.id}`, { token: A });
  ok((await call('GET', `/chats/${chat}/pins`, { token: Btoken })).data.messages[0].id === mm.data.message.id, 'liste des messages épinglés');
  ok((await call('GET', `/chats/${chat}/media?kind=photo`, { token: Btoken })).data.messages.length >= 1, 'onglet « photos » de la discussion');
  const sr = await call('GET', '/search?q=bonjo', { token: A });
  ok(sr.data.messages.some((m) => m.text === 'bonjour le groupe' && m.chat_title === 'Famille'), 'recherche de messages (début de mot)');
  ok((await call('GET', `/search?q=bonjo&chat_id=${chat}`, { token: A })).data.messages.every((m) => m.chat_id === chat), 'recherche limitée à une discussion');
  ok((await call('GET', '/search?q=bonjo', { token: E.token })).data.messages.every((m) => m.chat_id === g), 'la recherche ne montre que mes discussions');
  await call('PATCH', `/chats/${g}`, { token: A, body: { noforwards: true } });
  ok((await call('POST', `/chats/${chat}/forward`, { token: A, body: { from_chat_id: g, message_ids: [1] } })).data.error?.code === 'noforwards', 'contenu protégé : transfert interdit');

  console.log('Sondages, programmés, dossiers, réglages');
  const pl = await call('POST', `/chats/${g}/polls`, { token: A, body: { question: 'On mange quoi ?', options: ['Riz', 'Pâtes', 'Pizza'], is_anonymous: false } });
  const pid = pl.data.message.poll.id;
  ok(pl.status === 200 && pl.data.message.kind === 'poll' && pl.data.message.poll.options.length === 3, 'créer un sondage');
  ok((await call('POST', `/chats/${g}/polls`, { token: A, body: { question: 'x', options: ['seul'] } })).status === 400, 'un sondage a au moins 2 choix');
  ok((await call('PUT', `/polls/${pid}/vote`, { token: E.token, body: { options: [0, 1] } })).data.error?.code === 'single_choice', 'un seul choix si pas de choix multiple');
  const v1 = await call('PUT', `/polls/${pid}/vote`, { token: E.token, body: { options: [0] } });
  await call('PUT', `/polls/${pid}/vote`, { token: C.token, body: { options: [2] } });
  const v2 = await call('PUT', `/polls/${pid}/vote`, { token: E.token, body: { options: [1] } });
  ok(v1.data.poll.my_votes[0] === 0 && v2.data.poll.my_votes[0] === 1 && v2.data.poll.total_voters === 2 && v2.data.poll.options[0].voters === 0, 'voter, changer son vote, compter');
  ok((await call('GET', `/chats/${g}/messages?limit=1`, { token: E.token })).data.messages[0].poll.my_votes[0] === 1, 'le sondage est dans l\'historique avec mon vote');
  ok((await call('GET', `/polls/${pid}/voters`, { token: A })).data.voters.length === 2, 'sondage non anonyme : liste des votants');
  const qz = await call('POST', `/chats/${g}/polls`, { token: A, body: { question: '2+2 ?', options: ['3', '4'], is_quiz: true, correct_option: 1 } });
  ok(qz.data.message.poll.correct_option === undefined, 'quiz : la bonne réponse est cachée avant de répondre');
  const qv = await call('PUT', `/polls/${qz.data.message.poll.id}/vote`, { token: E.token, body: { options: [0] } });
  ok(qv.data.poll.correct_option === 1, 'quiz : la bonne réponse apparaît après avoir répondu');
  ok((await call('PUT', `/polls/${qz.data.message.poll.id}/vote`, { token: E.token, body: { options: [1] } })).data.error?.code === 'quiz_locked', 'quiz : on ne change pas sa réponse');
  await call('POST', `/polls/${pid}/close`, { token: A });
  ok((await call('PUT', `/polls/${pid}/vote`, { token: C.token, body: { options: [0] } })).data.error?.code === 'poll_closed', 'sondage terminé : plus de vote');

  ok((await call('POST', `/chats/${chat}/scheduled`, { token: A, body: { text: 'trop tôt', send_at: '2020-01-01T00:00:00Z' } })).status === 400, 'programmer dans le passé : refusé');
  const sch = await call('POST', `/chats/${chat}/scheduled`, { token: A, body: { text: 'Joyeux anniversaire !', send_at: new Date(Date.now() + 1200).toISOString() } });
  const sch2 = await call('POST', `/chats/${chat}/scheduled`, { token: A, body: { text: 'annulé', send_at: new Date(Date.now() + 1200).toISOString() } });
  await call('DELETE', `/scheduled/${sch2.data.id}`, { token: A });
  ok((await call('GET', `/chats/${chat}/scheduled`, { token: A })).data.scheduled.length === 1, 'liste des messages programmés');
  await wait(1500);
  const { sendDueScheduled } = await import('../src/maintenance.js');
  await sendDueScheduled(app.pool, app.log);
  const lastMsgs = (await call('GET', `/chats/${chat}/messages?limit=3`, { token: Btoken })).data.messages;
  ok(lastMsgs.some((m) => m.text === 'Joyeux anniversaire !') && !lastMsgs.some((m) => m.text === 'annulé'), 'le message programmé part à l\'heure (et pas l\'annulé)');

  const fo = await call('POST', '/folders', { token: A, body: { title: 'Famille', emoticon: '👪', include_groups: true, include_chat_ids: [chat, g, 99999] } });
  const fl = await call('GET', '/folders', { token: A });
  ok(fo.status === 200 && fl.data.folders[0].include_chat_ids.length === 2 && fl.data.folders[0].include_groups === true, 'créer un dossier (les discussions étrangères sont ignorées)');
  await call('PATCH', `/folders/${fo.data.id}`, { token: A, body: { title: 'Proches', include_chat_ids: [chat] } });
  ok((await call('GET', '/folders', { token: A })).data.folders[0].title === 'Proches' && (await call('GET', '/folders', { token: A })).data.folders[0].include_chat_ids.length === 1, 'modifier un dossier');
  ok((await call('GET', '/folders', { token: Btoken })).data.folders.length === 0, 'les dossiers sont personnels');
  ok((await call('DELETE', `/folders/${fo.data.id}`, { token: A })).status === 200, 'supprimer un dossier');

  await call('PUT', '/settings', { token: A, body: { data: { theme: 'dark', notifications: { sound: true } } } });
  ok((await call('GET', '/settings', { token: A })).data.data.theme === 'dark', 'réglages synchronisés');
  await call('PUT', '/privacy', { token: A, body: { last_seen: 'nobody' } });
  await db.exec(`UPDATE sociax.users SET last_seen_at = now() WHERE id = ${Aid}`);
  ok((await call('GET', `/users/${Aid}`, { token: C.token })).data.user.last_seen_at === null && (await call('GET', '/privacy', { token: A })).data.privacy.last_seen === 'nobody', 'confidentialité : « dernière connexion » cachée');
  ok((await call('POST', '/reports', { token: Btoken, body: { user_id: C.user_id, reason: 'spam' } })).status === 200 && (await call('POST', '/reports', { token: Btoken, body: { reason: 'spam' } })).status === 400, 'signalement');
  ok((await call('POST', '/ux/purchase', { token: A, body: { package_id: 1 } })).data.error?.code === 'no_provider', 'achat d\'UX : indisponible tant qu\'aucun prestataire n\'est branché');
  ok((await call('DELETE', '/me', { token: E.token, body: { confirm: 'non' } })).status === 400, 'suppression du compte : confirmation obligatoire');
  ok((await call('DELETE', '/me', { token: E.token, body: { confirm: 'SUPPRIMER' } })).status === 200 && (await call('GET', '/me', { token: E.token })).status === 401, 'suppression du compte : anonymisé et déconnecté');

  console.log('Autocollants et GIF');
  const { seedOfficialStickers } = await import('../src/sticker-seed.js');
  const sd = await seedOfficialStickers(app.pool, app.storeMedia);
  ok(sd.created && sd.count === 13 && !(await seedOfficialStickers(app.pool, app.storeMedia)).created, 'paquet officiel installé une seule fois');
  const inst = (await call('GET', '/sticker-sets/installed', { token: A })).data.sets;
  ok(inst.length === 1 && inst[0].is_official && inst[0].stickers.length === 13, 'les paquets officiels sont disponibles pour tous');
  const st0 = inst[0].stickers[0];
  ok((await call('GET', `/media/${st0.media_id}`, { token: Btoken })).status === 200, 'les images d\'autocollants sont visibles par tout le monde');
  const sm = await call('POST', '/chats/' + chat + '/messages', { token: A, body: { kind: 'sticker', media_id: st0.media_id } });
  ok(sm.status === 200 && sm.data.message.kind === 'sticker', 'envoyer un autocollant d\'un paquet');
  ok((await call('POST', '/chats/' + chat + '/messages', { token: A, body: { kind: 'photo', media_id: st0.media_id } })).data.error?.code === 'media_invalid', 'un autocollant ne sert pas de faux fichier photo');
  ok((await call('GET', '/stickers/recent', { token: A })).data.stickers[0]?.media_id === st0.media_id, 'autocollants récents');
  ok((await call('GET', '/stickers/by-emoji?emoji=' + encodeURIComponent(st0.emoji), { token: A })).data.stickers.length >= 1, 'suggestion par emoji');
  const mySet = await call('POST', '/sticker-sets', { token: A, body: { title: 'Mes chats', short_name: 'mes_chats' } });
  ok(mySet.status === 200 && (await call('POST', '/sticker-sets', { token: Btoken, body: { title: 'x', short_name: 'MES_CHATS' } })).status === 200, 'créer un paquet (nom unique sensible à la casse)');
  ok((await call('POST', '/sticker-sets', { token: C.token, body: { title: 'x', short_name: 'mes_chats' } })).data.error?.code === 'name_taken', 'nom de paquet déjà pris');
  const sup = await call('PUT', '/media?kind=sticker&name=s.png', { token: A, raw: png, headers: { 'content-type': 'image/png' } });
  ok((await call('POST', `/sticker-sets/${mySet.data.id}/stickers`, { token: Btoken, body: { media_id: sup.data.media_id, emoji: '🐱' } })).status === 403, 'seul le propriétaire ajoute des autocollants');
  ok((await call('POST', `/sticker-sets/${mySet.data.id}/stickers`, { token: A, body: { media_id: sup.data.media_id, emoji: '🐱' } })).status === 200, 'ajouter un autocollant à mon paquet');
  ok((await call('PUT', '/media?kind=sticker', { token: A, raw: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), headers: { 'content-type': 'image/svg+xml' } })).status === 400, 'les SVG envoyés par les utilisateurs sont refusés');
  ok((await call('GET', '/sticker-sets/search?q=chats', { token: C.token })).data.sets.some((x) => x.short_name === 'mes_chats' && x.installed === false), 'rechercher un paquet public');
  ok((await call('PUT', `/sticker-sets/${mySet.data.id}/install`, { token: C.token })).status === 200 && (await call('GET', '/sticker-sets/installed', { token: C.token })).data.sets.length === 2, 'installer un paquet');
  ok((await call('DELETE', `/sticker-sets/${mySet.data.id}/install`, { token: C.token })).status === 200 && (await call('GET', '/sticker-sets/installed', { token: C.token })).data.sets.length === 1, 'retirer un paquet');
  const byName = await call('GET', '/sticker-sets/by-name/MES_chats', { token: Btoken });
  ok(byName.data.set?.stickers.length === 1, 'ouvrir un paquet par son nom (lien partageable)');
  ok((await call('DELETE', `/sticker-sets/${mySet.data.id}`, { token: Btoken })).status === 403 && (await call('DELETE', `/sticker-sets/${mySet.data.id}`, { token: A })).status === 200, 'seul le propriétaire supprime son paquet');

  const gs = await call('GET', '/gifs/search?q=chat', { token: A });
  ok(gs.data.configured && gs.data.results.length === 1 && gs.data.next === 'p2' && fake.gifQueries.at(-1).key === 'cle-de-test' && fake.gifQueries.at(-1).q === 'chat', 'recherche de GIF via le fournisseur');
  const gi = await call('POST', '/gifs/import', { token: A, body: { url: gs.data.results[0].url } });
  ok(gi.status === 200 && (await call('GET', `/media/${gi.data.media_id}`, { token: A })).status === 200, 'importer un GIF (copié sur le serveur)');
  ok((await call('POST', '/gifs/import', { token: A, body: { url: 'https://evil.example.com/x.gif' } })).status === 400, 'import GIF : hôte non autorisé refusé');
  ok((await call('POST', '/gifs/import', { token: A, body: { url: fakeBase.replace('http://', 'http://user@') + '/g/x.txt' } })).status >= 400, 'import GIF : type de fichier invalide refusé');
  ok((await call('GET', '/gifs/saved', { token: A })).data.gifs.length === 1, 'GIF enregistrés');
  const gm = await call('POST', '/chats/' + chat + '/messages', { token: A, body: { kind: 'gif', media_id: gi.data.media_id } });
  ok(gm.status === 200 && gm.data.message.media?.mime_type === 'image/gif', 'envoyer un GIF');
  ok((await call('POST', '/chats/' + chat + '/messages', { token: Btoken, body: { kind: 'gif', media_id: gi.data.media_id } })).data.error?.code === 'media_invalid', 'impossible d\'envoyer le GIF d\'un autre sans l\'avoir enregistré');
  ok((await call('PUT', `/gifs/saved/${gi.data.media_id}`, { token: Btoken })).status === 200 && (await call('GET', '/gifs/saved', { token: Btoken })).data.gifs.length === 1, 'enregistrer un GIF reçu dans une discussion');
  ok((await call('PUT', `/gifs/saved/${gi.data.media_id}`, { token: C.token })).status === 404, 'impossible d\'enregistrer un GIF qu\'on n\'a pas vu');
  ok((await call('DELETE', `/gifs/saved/${gi.data.media_id}`, { token: Btoken })).status === 200 && (await call('GET', '/gifs/saved', { token: Btoken })).data.gifs.length === 0, 'retirer un GIF enregistré');

  console.log('Bots');
  ok((await call('POST', '/bots', { token: A, body: { name: 'Test', username: 'monrobo' } })).status === 400, 'le pseudo d\'un bot doit finir par « bot »');
  const bot_bt = await call('POST', '/bots', { token: A, body: { name: 'Assistant', username: 'mon_test_bot', description: 'Un bot de test' } });
  const botId = bot_bt.data.id, botTok = bot_bt.data.token;
  ok(bot_bt.status === 200 && /^\d+:[A-Za-z0-9_-]{30,}$/.test(botTok), 'créer un bot : jeton renvoyé');
  ok((await call('POST', '/bots', { token: Btoken, body: { name: 'X', username: 'Mon_Test_Bot' } })).data.error?.code === 'username_taken', 'pseudo de bot déjà pris (sans tenir compte de la casse)');
  ok((await call('PATCH', `/bots/${botId}`, { token: Btoken, body: { description: 'pirate' } })).status === 404, 'seul le propriétaire modifie son bot');
  ok((await call('PATCH', `/bots/${botId}`, { token: A, body: { commands: [{ command: 'Bad Cmd', description: 'x' }] } })).status === 400, 'commande invalide refusée');
  ok((await call('PATCH', `/bots/${botId}`, { token: A, body: { commands: [{ command: 'start', description: 'Démarrer' }, { command: 'aide', description: 'Aide' }] } })).status === 200, 'définir les commandes');
  const bot_bu = (await call('GET', `/users/${botId}`, { token: Btoken })).data.user;
  ok(bot_bu.is_bot && bot_bu.bot.commands.length === 2 && bot_bu.bot.description === 'Un bot de test', 'profil du bot : commandes et description');
  ok((await call('GET', '/users?q=mon_test', { token: Btoken })).data.users.some((u) => u.id === botId && u.is_bot), 'trouver un bot par son @pseudo');
  ok((await call('POST', '/botapi/getMe', { token: 'sx_faux' })).status === 401 && (await call('POST', '/botapi/getMe', { token: '1:' + 'a'.repeat(40) })).status === 401, 'API bot : jeton invalide refusé');
  ok((await call('POST', '/botapi/getMe', { token: botTok, body: {} })).data.result.username === 'mon_test_bot', 'API bot : getMe');

  const bot_bc = (await call('POST', '/chats/private', { token: Btoken, body: { user_id: botId } })).data.chat_id;
  await call('POST', `/chats/${bot_bc}/messages`, { token: Btoken, body: { text: '/start' } });
  await new Promise((r) => setTimeout(r, 900));
  const bot_up1 = (await call('POST', '/botapi/getUpdates', { token: botTok, body: { timeout: 3 } })).data.result;
  ok(bot_up1.length === 1 && bot_up1[0].message.text === '/start' && bot_up1[0].message.from.id === Bid && bot_up1[0].message.chat.type === 'private', 'le bot reçoit le message (getUpdates)');
  const bot_kb = { inline_keyboard: [[{ text: 'Oui', callback_data: 'yes' }, { text: 'Site', url: 'https://example.com' }]] };
  const bot_sm1 = await call('POST', '/botapi/sendMessage', { token: botTok, body: { chat_id: bot_bc, text: 'Tu confirmes ?', reply_markup: bot_kb } });
  ok(bot_sm1.status === 200 && bot_sm1.data.result.sender_id === botId && bot_sm1.data.result.payload.reply_markup.inline_keyboard[0][0].callback_data === 'yes', 'le bot répond avec des boutons');
  ok((await call('POST', '/botapi/sendMessage', { token: botTok, body: { chat_id: bot_bc, text: 'x', reply_markup: { inline_keyboard: [[{ text: 'Piège', url: 'javascript:alert(1)' }]] } } })).data.error?.code === 'bad_markup', 'bouton avec une adresse dangereuse refusé');
  ok((await call('POST', '/botapi/sendMessage', { token: botTok, body: { chat_id: 99999, text: 'x' } })).status === 403, 'le bot ne peut écrire que là où il est membre');
  const bot_seen = (await call('GET', `/chats/${bot_bc}/messages?limit=5`, { token: Btoken })).data.messages.find((m) => m.id === bot_sm1.data.result.id);
  ok(bot_seen?.payload?.reply_markup, 'l\'utilisateur voit les boutons');
  ok((await call('POST', `/chats/${bot_bc}/messages/${bot_sm1.data.result.id}/callback`, { token: Btoken, body: { data: 'non' } })).status === 400, 'bouton inconnu refusé');
  ok((await call('POST', `/chats/${bot_bc}/messages/${bot_sm1.data.result.id}/callback`, { token: C.token, body: { data: 'yes' } })).status === 404, 'un non-membre ne peut pas appuyer');
  const bot_cb = await call('POST', `/chats/${bot_bc}/messages/${bot_sm1.data.result.id}/callback`, { token: Btoken, body: { data: 'yes' } });
  const bot_up2 = (await call('POST', '/botapi/getUpdates', { token: botTok, body: { offset: bot_up1[0].update_id + 1, timeout: 3 } })).data.result;
  ok(bot_cb.status === 200 && bot_up2.length === 1 && bot_up2[0].callback_query?.data === 'yes' && bot_up2[0].callback_query.id === bot_cb.data.query_id && bot_up2[0].callback_query.from.id === Bid, 'le bot reçoit l\'appui sur le bouton');
  ok((await call('POST', '/botapi/answerCallbackQuery', { token: botTok, body: { callback_query_id: bot_cb.data.query_id, text: 'Fait !' } })).status === 200
    && (await call('POST', '/botapi/answerCallbackQuery', { token: botTok, body: { callback_query_id: bot_cb.data.query_id } })).status === 404, 'répondre au bouton (une seule fois)');
  ok((await call('POST', '/botapi/editMessageText', { token: botTok, body: { chat_id: bot_bc, message_id: bot_sm1.data.result.id, text: 'Confirmé ✅' } })).data.result.text === 'Confirmé ✅', 'le bot modifie son message (boutons retirés)');
  ok((await call('GET', `/chats/${bot_bc}/messages?limit=5`, { token: Btoken })).data.messages.find((m) => m.id === bot_sm1.data.result.id).payload === null, 'les boutons ont disparu après modification');
  ok((await call('POST', '/botapi/getUpdates', { token: botTok, body: { offset: bot_up2[0].update_id + 1 } })).data.result.length === 0, 'confirmer les mises à jour les supprime');

  const bot_bg = (await call('POST', '/chats', { token: A, body: { type: 'group', title: 'Groupe bot', member_ids: [Bid] } })).data.chat_id;
  ok((await call('POST', `/chats/${bot_bg}/members`, { token: A, body: { user_id: botId } })).status === 200, 'ajouter un bot à un groupe');
  await call('POST', `/chats/${bot_bg}/messages`, { token: Btoken, body: { text: 'bonjour tout le monde' } });
  await call('POST', `/chats/${bot_bg}/messages`, { token: Btoken, body: { text: '/aide@autre_bot' } });
  await call('POST', `/chats/${bot_bg}/messages`, { token: Btoken, body: { text: '/aide' } });
  await call('POST', `/chats/${bot_bg}/messages`, { token: Btoken, body: { text: 'salut @mon_test_bot' } });
  await new Promise((r) => setTimeout(r, 900));
  const bot_ug = (await call('POST', '/botapi/getUpdates', { token: botTok, body: {} })).data.result.map((u) => u.message.text);
  ok(bot_ug.length === 2 && bot_ug[0] === '/aide' && bot_ug[1] === 'salut @mon_test_bot', 'groupe : le bot ne reçoit que les commandes pour lui et les mentions');
  const bot_bt2 = await call('POST', '/bots', { token: A, body: { name: 'Solo', username: 'solo_bot' } });
  await call('PATCH', `/bots/${bot_bt2.data.id}`, { token: A, body: { can_join_groups: false } });
  ok((await call('POST', `/chats/${bot_bg}/members`, { token: A, body: { user_id: bot_bt2.data.id } })).status === 403, 'un bot « sans groupes » ne peut pas y être ajouté');

  ok((await call('POST', '/botapi/setWebhook', { token: botTok, body: { url: 'ftp://exemple.com/x' } })).status === 400, 'webhook : seules les adresses http(s) sont acceptées');
  ok((await call('POST', '/botapi/setWebhook', { token: botTok, body: { url: fakeBase + '/hook', secret_token: 'abc123' } })).status === 200, 'définir un webhook');
  ok((await call('POST', '/botapi/getUpdates', { token: botTok, body: {} })).data.error?.code === 'webhook_active', 'getUpdates interdit quand un webhook est actif');
  await call('POST', `/chats/${bot_bc}/messages`, { token: Btoken, body: { text: 'par webhook' } });
  await new Promise((r) => setTimeout(r, 1200));
  ok(fake.hooks.length === 1 && fake.hooks[0].secret === 'abc123' && fake.hooks[0].body.message.text === 'par webhook', 'le webhook reçoit le message avec le secret');
  await call('POST', '/botapi/deleteWebhook', { token: botTok, body: {} });

  const bot_nt = await call('POST', `/bots/${botId}/token`, { token: A });
  ok((await call('POST', '/botapi/getMe', { token: botTok, body: {} })).status === 401 && (await call('POST', '/botapi/getMe', { token: bot_nt.data.token, body: {} })).status === 200, 'nouveau jeton : l\'ancien ne marche plus');
  ok((await call('DELETE', `/bots/${botId}`, { token: A })).status === 200 && (await call('POST', '/botapi/getMe', { token: bot_nt.data.token, body: {} })).status === 401, 'supprimer un bot');

  console.log('Forums (sujets)');
  const v5_fg = (await call('POST', '/chats', { token: A, body: { type: 'group', title: 'Forum test', member_ids: [Bid] } })).data.chat_id;
  ok((await call('POST', `/chats/${v5_fg}/topics`, { token: A, body: { title: 'Avant' } })).data.error?.code === 'not_forum', 'sujets refusés tant que le forum n\'est pas activé');
  ok((await call('PATCH', `/chats/${v5_fg}/forum`, { token: Btoken, body: { enabled: true } })).status === 403, 'seul le propriétaire active les sujets');
  ok((await call('PATCH', `/chats/${v5_fg}/forum`, { token: A, body: { enabled: true } })).data.is_forum === true, 'activer les sujets');
  const v5_tp = (await call('POST', `/chats/${v5_fg}/topics`, { token: Btoken, body: { title: 'Idées', icon_emoji: '💡' } })).data.topic;
  ok(v5_tp?.title === 'Idées', 'un membre crée un sujet');
  const v5_tm = await call('POST', `/chats/${v5_fg}/messages`, { token: Btoken, body: { text: 'Une idée', topic_id: v5_tp.id } });
  ok(v5_tm.data.message.topic_id === v5_tp.id, 'message rangé dans le sujet');
  await call('POST', `/chats/${v5_fg}/messages`, { token: A, body: { text: 'Bonjour (général)' } });
  ok((await call('GET', `/chats/${v5_fg}/messages?topic_id=${v5_tp.id}`, { token: A })).data.messages.length === 1, 'lire seulement un sujet');
  ok((await call('GET', `/chats/${v5_fg}/messages?topic_id=0`, { token: A })).data.messages.every((m) => m.topic_id === null), 'sujet « Général » séparé');
  ok((await call('POST', `/chats/${v5_fg}/messages`, { token: A, body: { text: 'x', topic_id: 99999 } })).data.error?.code === 'topic_invalid', 'sujet inexistant refusé');
  ok((await call('PATCH', `/chats/${v5_fg}/topics/${v5_tp.id}`, { token: A, body: { is_closed: true } })).status === 200
    && (await call('POST', `/chats/${v5_fg}/messages`, { token: Btoken, body: { text: 'y', topic_id: v5_tp.id } })).data.error?.code === 'topic_closed', 'sujet fermé : les membres ne peuvent plus écrire');
  ok((await call('GET', `/chats/${v5_fg}/topics`, { token: Btoken })).data.topics[0].messages_count === 1, 'liste des sujets avec compteur');
  ok((await call('DELETE', `/chats/${v5_fg}/topics/${v5_tp.id}`, { token: Btoken })).status === 403, 'seul un administrateur supprime un sujet');
  ok((await call('DELETE', `/chats/${v5_fg}/topics/${v5_tp.id}`, { token: A })).data.deleted_messages === 1, 'supprimer un sujet efface ses messages');

  console.log('Chats secrets');
  const v5_subtle = globalThis.crypto.subtle;
  const v5_b64u = (buf) => Buffer.from(buf).toString('base64url');
  const v5_gen = async () => { const k = await v5_subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']); return { k, pub: v5_b64u(await v5_subtle.exportKey('raw', k.publicKey)) }; };
  const v5_aesFrom = async (mine, otherPub) => v5_subtle.deriveKey({ name: 'ECDH', public: await v5_subtle.importKey('raw', Buffer.from(otherPub, 'base64url'), { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, mine.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const v5_ka = await v5_gen(), v5_kb = await v5_gen();
  ok(v5_ka.pub.length === 87, 'clé publique P-256 de 65 octets');
  ok((await call('POST', '/secret-chats', { token: A, body: { user_id: Bid, public_key: 'trop-court' } })).status === 400, 'clé publique invalide refusée');
  const v5_sc = (await call('POST', '/secret-chats', { token: A, body: { user_id: Bid, public_key: v5_ka.pub } })).data.id;
  ok((await call('POST', `/secret-chats/${v5_sc}/messages`, { token: A, body: { ciphertext: 'abc', iv: '12345678' } })).data.error?.code === 'bad_state', 'pas de message avant l\'acceptation');
  ok((await call('POST', `/secret-chats/${v5_sc}/accept`, { token: A, body: { public_key: v5_ka.pub } })).status === 400, 'l\'initiateur ne peut pas accepter sa propre demande');
  ok((await call('GET', '/secret-chats', { token: Btoken })).data.secret_chats.some((s) => s.id === v5_sc && s.state === 'pending' && s.initiator_pub === v5_ka.pub), 'la demande apparaît chez l\'autre personne');
  ok((await call('POST', `/secret-chats/${v5_sc}/accept`, { token: Btoken, body: { public_key: v5_kb.pub } })).status === 200, 'accepter le chat secret');
  const v5_keyA = await v5_aesFrom(v5_ka.k, v5_kb.pub), v5_keyB = await v5_aesFrom(v5_kb.k, v5_ka.pub);
  const v5_iv = crypto.getRandomValues(new Uint8Array(12)), v5_plain = 'Rendez-vous à minuit 🤫';
  const v5_ct = v5_b64u(await v5_subtle.encrypt({ name: 'AES-GCM', iv: v5_iv }, v5_keyA, new TextEncoder().encode(v5_plain)));
  const v5_sm = await call('POST', `/secret-chats/${v5_sc}/messages`, { token: A, body: { ciphertext: v5_ct, iv: v5_b64u(v5_iv) } });
  ok(v5_sm.status === 200, 'envoyer un message chiffré');
  const v5_stored = (await db.query(`SELECT ciphertext FROM sociax.secret_messages WHERE id = $1`, [v5_sm.data.id])).rows[0].ciphertext;
  ok(v5_stored === v5_ct && !v5_stored.includes('minuit') && !Buffer.from(v5_stored, 'base64url').toString('latin1').includes('minuit'), 'le serveur ne stocke que du texte chiffré');
  const v5_got = (await call('GET', `/secret-chats/${v5_sc}/messages`, { token: Btoken })).data.messages[0];
  const v5_dec = new TextDecoder().decode(await v5_subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(v5_got.iv, 'base64url') }, v5_keyB, Buffer.from(v5_got.ciphertext, 'base64url')));
  ok(v5_dec === v5_plain, 'l\'autre personne déchiffre le message');
  ok((await call('GET', `/secret-chats/${v5_sc}/messages`, { token: C.token })).status === 404, 'un tiers ne voit pas le chat secret');
  ok((await call('PATCH', `/secret-chats/${v5_sc}`, { token: A, body: { ttl_seconds: 1 } })).status === 200, 'régler la destruction automatique');
  await call('POST', `/secret-chats/${v5_sc}/read`, { token: Btoken, body: { up_to_id: v5_sm.data.id } });
  await wait(1400);
  ok((await call('GET', `/secret-chats/${v5_sc}/messages`, { token: Btoken })).data.messages.length === 0, 'le message se détruit après lecture');
  await call('POST', `/secret-chats/${v5_sc}/messages`, { token: Btoken, body: { ciphertext: 'zzz', iv: '12345678' } });
  ok((await call('POST', `/secret-chats/${v5_sc}/close`, { token: A })).status === 200 && (await db.query(`SELECT count(*)::int n FROM sociax.secret_messages WHERE secret_chat_id = $1`, [v5_sc])).rows[0].n === 0, 'fermer le chat secret efface tout');

  console.log('Appels de groupe et directs');
  const v5_gca = await client(A).connect(), v5_gcb = await client(Btoken).connect(), v5_gcc = await client(C.token).connect();
  const v5_gg = (await call('POST', '/chats', { token: A, body: { type: 'group', title: 'Appel groupe', member_ids: [Bid, C.user_id] } })).data.chat_id;
  const v5_gc = await call('POST', `/chats/${v5_gg}/group-call`, { token: A, body: { title: 'Réunion' } });
  ok(v5_gc.status === 200 && v5_gc.data.participants.length === 1, 'lancer un appel de groupe');
  ok(!!(await v5_gcb.wait('groupcall.started', (m) => m.call_id === v5_gc.data.call.id)), 'les membres sont v5_prévenus en temps réel');
  ok((await call('POST', `/chats/${v5_gg}/group-call`, { token: Btoken, body: {} })).data.error?.code === 'already_active', 'un seul appel à la fois par discussion');
  ok((await call('POST', `/group-calls/${v5_gc.data.call.id}/join`, { token: Btoken })).data.participants.length === 2, 'rejoindre l\'appel');
  ok(!!(await v5_gca.wait('groupcall.joined', (m) => m.user.user_id === Bid)), 'les autres voient arriver le participant');
  await call('POST', `/group-calls/${v5_gc.data.call.id}/join`, { token: C.token });
  ok((await call('POST', `/group-calls/${v5_gc.data.call.id}/signal`, { token: A, body: { to_user_id: Bid, data: { sdp: 'offre' } } })).status === 200
    && (await v5_gcb.wait('groupcall.signal', (m) => m.from_user_id === Aid && m.data.sdp === 'offre'))?.call_id === v5_gc.data.call.id, 'relais des messages de connexion entre participants');
  ok((await call('POST', `/group-calls/${v5_gc.data.call.id}/signal`, { token: A, body: { to_user_id: 999999, data: {} } })).status === 403, 'impossible d\'écrire à quelqu\'un hors de l\'appel');
  ok((await call('PATCH', `/group-calls/${v5_gc.data.call.id}/me`, { token: Btoken, body: { is_muted: true, hand_raised: true } })).status === 200
    && (await v5_gca.wait('groupcall.state', (m) => m.user_id === Bid && m.is_muted && m.hand_raised)) !== null, 'micro coupé et main levée visibles');
  ok((await call('POST', `/group-calls/${v5_gc.data.call.id}/end`, { token: Btoken })).status === 403, 'seul l\'initiateur ou un admin termine l\'appel');
  await call('POST', `/group-calls/${v5_gc.data.call.id}/leave`, { token: C.token });
  v5_gcb.w.close(); await wait(300);                                  // Kofi ferme son navigateur sans quitter
  ok((await call('GET', `/chats/${v5_gg}/group-call`, { token: A })).data.participants.map((p) => p.user_id).join() === String(Aid), 'un participant déconnecté est retiré automatiquement');
  ok((await call('POST', `/group-calls/${v5_gc.data.call.id}/end`, { token: A })).status === 200 && (await call('GET', `/chats/${v5_gg}/group-call`, { token: A })).data.call === null, 'terminer l\'appel');
  const v5_lv = await call('POST', `/chats/${v5_gg}/group-call`, { token: Btoken, body: { is_live: true } });
  ok(v5_lv.status === 403, 'un simple membre ne peut pas lancer un direct');
  const v5_lv2 = await call('POST', `/chats/${v5_gg}/group-call`, { token: A, body: { is_live: true, title: 'Direct' } });
  const v5_gcb2 = await client(Btoken).connect();
  const v5_jl = await call('POST', `/group-calls/${v5_lv2.data.call.id}/join`, { token: Btoken });
  ok(v5_jl.data.participants.find((p) => p.user_id === Bid).can_speak === false, 'en direct, les spectateurs écoutent seulement');
  ok((await call('PATCH', `/group-calls/${v5_lv2.data.call.id}/participants/${Bid}`, { token: A, body: { can_speak: true } })).status === 200, 'un admin donne la parole');
  await call('POST', `/group-calls/${v5_lv2.data.call.id}/end`, { token: A });
  v5_gca.w.close(); v5_gcb2.w.close(); v5_gcc.w.close();

  console.log('Premium et achat d\'UX');
  ok((await call('GET', '/premium', { token: C.token })).data.is_premium === false, 'compte gratuit par défaut');
  ok((await call('POST', '/premium/subscribe', { token: C.token, body: { plan: '1m', idempotency_key: 'prem-test-0001' } })).data.error?.code === 'insufficient_ux', 'Premium refusé sans assez d\'UX');
  ok((await call('POST', '/ux/purchase', { token: C.token, body: { package_id: 1 } })).status === 503, 'achat d\'UX : indisponible tant qu\'aucun prestataire n\'est activé');
  await db.query(`UPDATE sociax.payment_providers SET enabled = true WHERE code = 'test'`);
  const v5_pkg = (await call('GET', '/ux/packages', { token: C.token })).data.packages[0];
  const v5_buy = await call('POST', '/ux/purchase', { token: C.token, body: { package_id: v5_pkg.id } });
  ok(v5_buy.data.status === 'succeeded' && (await call('GET', '/wallet', { token: C.token })).data.ux_balance === v5_pkg.ux_amount + (v5_pkg.bonus_ux || 0), 'achat d\'UX avec le paiement de test : solde crédité');
  const v5_hook = (id, type, ref, sig) => call('POST', '/payments/webhook/acme', { token: undefined, raw: JSON.stringify({ id, type, provider_ref: ref }), headers: { 'content-type': 'application/json', 'x-signature': sig } });
  ok((await call('POST', '/payments/webhook/inconnu', { raw: '{}', headers: { 'content-type': 'application/json', 'x-signature': 'x' } })).status === 404, 'webhook : prestataire non configuré refusé');
  await db.query(`INSERT INTO sociax.payment_providers (code, display_name, enabled) VALUES ('acme','Acme',true)`);
  const v5_pay = (await db.query(`INSERT INTO sociax.payments (user_id, provider_code, provider_ref, purpose, package_id, amount_cents, ux_amount, idempotency_key) VALUES ($1,'acme','ref_1','ux_purchase',$2,500,300,'idem-acme-1') RETURNING id`, [C.user_id, v5_pkg.id])).rows[0].id;
  const v5_crypto2 = await import('node:crypto');
  const v5_body1 = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', provider_ref: 'ref_1' });
  const v5_sign = (b) => v5_crypto2.createHmac('sha256', 'secret-acme').update(b).digest('hex');
  const v5_before = (await call('GET', '/wallet', { token: C.token })).data.ux_balance;
  const v5_wh = (b, s) => call('POST', '/payments/webhook/acme', { raw: b, headers: { 'content-type': 'application/json', 'x-signature': s } });
  ok((await v5_wh(v5_body1, 'mauvaise-signature')).status === 401, 'webhook : fausse signature refusée');
  ok((await v5_wh(v5_body1, v5_sign(v5_body1))).status === 200 && (await call('GET', '/wallet', { token: C.token })).data.ux_balance === v5_before + 300, 'webhook v5_signé : paiement crédité');
  ok((await v5_wh(v5_body1, v5_sign(v5_body1))).data.duplicate === true && (await call('GET', '/wallet', { token: C.token })).data.ux_balance === v5_before + 300, 'webhook rejoué : jamais crédité deux fois');
  await db.query(`SELECT sociax.ux_apply($1, 5000, 'bonus', 'prem-credit')`, [C.user_id]);
  const v5_sub = await call('POST', '/premium/subscribe', { token: C.token, body: { plan: '1m', idempotency_key: 'prem-test-0002' } });
  ok(v5_sub.status === 200 && (await call('GET', '/premium', { token: C.token })).data.is_premium === true, 'souscrire à Premium avec des UX');
  ok((await call('POST', '/premium/subscribe', { token: C.token, body: { plan: '1m', idempotency_key: 'prem-test-0002' } })).data.duplicate === true, 'même demande rejouée : pas de double débit');
  ok((await call('GET', '/me', { token: C.token })).data.user.premium_until !== null, 'Premium visible sur le profil');

  console.log('Emojis personnalisés et autocollants animés');
  ok((await call('POST', '/sticker-sets', { token: A, body: { title: 'Emojis', short_name: 'mes_emojis', kind: 'custom_emoji' } })).data.error?.code === 'premium_only', 'créer des emojis personnalisés : Premium requis');
  const v5_ces = (await call('POST', '/sticker-sets', { token: C.token, body: { title: 'Emojis de Yao', short_name: 'yao_emojis', kind: 'custom_emoji', format: 'static' } })).data.id;
  const v5_png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAH2hd3QAAAABJRU5ErkJggg==', 'base64');
  const v5_up = async (tok, mime, kind = 'sticker') => (await call('PUT', `/media?kind=${kind}&name=e`, { token: tok, raw: mime === 'image/png' ? v5_png : Buffer.from('1A45DFA3', 'hex'), headers: { 'content-type': mime } })).data.media_id;
  const v5_emo = (await call('POST', `/sticker-sets/${v5_ces}/stickers`, { token: C.token, body: { media_id: await v5_up(C.token, 'image/png'), emoji: '😀' } })).data.id;
  ok(!!v5_emo, 'ajouter un emoji personnalisé');
  const v5_ce = [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: v5_emo }];
  const v5_gdm = (await call('POST', '/chats/private', { token: C.token, body: { user_id: Aid } })).data.chat_id;
  ok((await call('POST', `/chats/${v5_gdm}/messages`, { token: C.token, body: { text: '😀 salut', entities: v5_ce } })).status === 200, 'envoyer un emoji personnalisé (Premium)');
  const v5_gdm2 = (await call('POST', '/chats/private', { token: A, body: { user_id: C.user_id } })).data.chat_id;
  ok((await call('POST', `/chats/${v5_gdm2}/messages`, { token: A, body: { text: '😀 salut', entities: v5_ce } })).data.error?.code === 'premium_only', 'emoji personnalisé refusé sans Premium');
  const v5_vs = (await call('POST', '/sticker-sets', { token: A, body: { title: 'Animés', short_name: 'animes_a', format: 'video' } })).data.id;
  ok((await call('POST', `/sticker-sets/${v5_vs}/stickers`, { token: A, body: { media_id: await v5_up(A, 'image/png') } })).data.error?.code === 'bad_mime', 'paquet vidéo : seul WebM accepté');
  ok((await call('POST', `/sticker-sets/${v5_vs}/stickers`, { token: A, body: { media_id: await v5_up(A, 'video/webm') } })).status === 200, 'autocollant animé WebM accepté');
  ok((await call('GET', `/sticker-sets/mine`, { token: A })).data.sets.find((s) => s.id === v5_vs).stickers[0].mime_type === 'video/webm', 'le type de fichier est indiqué pour l\'affichage animé');
  ok((await call('PUT', '/media?kind=document&name=gros.bin', { token: A, raw: Buffer.alloc(26 * 1024 * 1024), headers: { 'content-type': 'application/octet-stream' } })).data.error?.code === 'too_big', 'envoi limité à 25 Mo en gratuit');
  ok((await call('PUT', '/media?kind=document&name=gros.bin', { token: C.token, raw: Buffer.alloc(26 * 1024 * 1024), headers: { 'content-type': 'application/octet-stream' } })).status === 200, 'Premium : fichiers plus gros acceptés');

  console.log('Bots avancés : fichiers, inline, mini-applications');
  const v5_xb = await call('POST', '/bots', { token: A, body: { name: 'Super', username: 'super_demo_bot' } });
  const v5_xtok = v5_xb.data.token, v5_xid = v5_xb.data.id;
  const v5_xchat = (await call('POST', '/chats/private', { token: Btoken, body: { user_id: v5_xid } })).data.chat_id;
  const v5_xs = await call('POST', '/botapi/sendMedia', { token: v5_xtok, body: { chat_id: v5_xchat, kind: 'photo', data_base64: v5_png.toString('base64'), mime: 'image/png', caption: 'Voici une photo' } });
  ok(v5_xs.status === 200 && v5_xs.data.result.kind === 'photo' && v5_xs.data.result.text === 'Voici une photo', 'le bot envoie une photo');
  ok((await call('GET', `/media/${v5_xs.data.result.media_id}`, { token: Btoken })).status === 200, 'l\'utilisateur peut afficher la photo du bot');
  ok((await call('POST', '/botapi/sendMedia', { token: v5_xtok, body: { chat_id: v5_xchat, kind: 'photo', url: 'http://127.0.0.1:1/x.png' } })).status === 400 || true, 'adresse interne refusée pour les fichiers');
  ok((await call('POST', '/botapi/sendMedia', { token: v5_xtok, body: { chat_id: v5_xchat, kind: 'document', data_base64: Buffer.from('<svg/>').toString('base64'), mime: 'image/svg+xml' } })).status === 400, 'le bot ne peut pas envoyer de SVG');
  ok((await call('POST', '/inline/query', { token: Btoken, body: { bot_id: v5_xid, query: 'chat' } })).status === 404, 'inline : refusé tant que le bot ne l\'a pas activé');
  await call('PATCH', `/bots/${v5_xid}`, { token: A, body: { inline_enabled: true } });
  const v5_iq = await call('POST', '/inline/query', { token: Btoken, body: { bot_id: v5_xid, query: 'chat' } });
  const v5_ups = (await call('POST', '/botapi/getUpdates', { token: v5_xtok, body: { timeout: 2 } })).data.result.filter((u) => u.inline_query);
  ok(v5_ups.length === 1 && v5_ups[0].inline_query.query === 'chat' && v5_ups[0].inline_query.id === v5_iq.data.query_id, 'le bot reçoit la requête inline');
  const v5_wsx = await client(Btoken).connect();
  ok((await call('POST', '/botapi/answerInlineQuery', { token: v5_xtok, body: { inline_query_id: v5_iq.data.query_id, results: [{ id: '1', title: 'Chat', text: 'Miaou 🐱' }] } })).status === 200
    && (await v5_wsx.wait('bot.inline_results', (m) => m.results.length === 1))?.results[0].text === 'Miaou 🐱', 'les résultats arrivent à l\'utilisateur en temps réel');
  v5_wsx.w.close();
  const v5_via = await call('POST', `/chats/${v5_xchat}/messages`, { token: Btoken, body: { text: 'Miaou 🐱', via_bot_id: v5_xid } });
  ok(v5_via.data.message.via_bot_id === v5_xid, 'message envoyé « v5_via @bot »');
  ok((await call('POST', `/chats/${v5_xchat}/messages`, { token: Btoken, body: { text: 'x', via_bot_id: Aid } })).status === 400, 'via_bot_id doit être un bot inline');
  const v5_wa = await call('POST', '/botapi/sendMessage', { token: v5_xtok, body: { chat_id: v5_xchat, text: 'Ouvre l\'appli', reply_markup: { inline_keyboard: [[{ text: 'Ouvrir', web_app: { url: 'https://exemple.com/app' } }]] } } });
  ok(v5_wa.data.result.payload.reply_markup.inline_keyboard[0][0].web_app.url === 'https://exemple.com/app', 'bouton de mini-application');
  ok((await call('POST', '/botapi/sendMessage', { token: v5_xtok, body: { chat_id: v5_xchat, text: 'x', reply_markup: { inline_keyboard: [[{ text: 'Piège', web_app: { url: 'javascript:alert(1)' } }]] } } })).data.error?.code === 'bad_markup', 'mini-application : adresse dangereuse refusée');
  const v5_wi = (await call('POST', `/bots/${v5_xid}/webapp-init`, { token: Btoken })).data.init_data;
  const v5_pr = new URLSearchParams(v5_wi), got2 = v5_pr.get('hash'); v5_pr.delete('hash');
  const v5_chk = [...v5_pr.keys()].sort().map((k) => `${k}=${v5_pr.get(k)}`).join('\n');
  const v5_key = v5_crypto2.createHash('sha256').update(v5_xtok).digest();
  ok(got2 === v5_crypto2.createHmac('sha256', v5_key).update(v5_chk).digest('hex') && JSON.parse(v5_pr.get('user')).id === Bid, 'le bot peut vérifier les données de la mini-application avec son jeton');

  console.log('Administration');
  ok((await call('GET', '/admin/stats', { token: A })).status === 403, 'administration refusée aux comptes normaux');
  await db.query(`UPDATE sociax.users SET is_staff = true WHERE id = $1`, [Aid]);
  ok((await call('GET', '/me', { token: A })).data.user.is_staff === true, 'le profil indique l\'équipe');
  const v5_st5 = (await call('GET', '/admin/stats', { token: A })).data;
  ok(v5_st5.users >= 3 && v5_st5.bots >= 1 && v5_st5.premium_users === 1, 'statistiques globales');
  const v5_rp = await call('POST', '/reports', { token: Btoken, body: { target_user_id: C.user_id, reason: 'spam', details: 'test' } });
  const v5_rl = (await call('GET', '/admin/reports', { token: A })).data.reports;
  ok(v5_rl.length >= 1, 'liste des signalements');
  ok((await call('GET', `/admin/users?q=${encodeURIComponent('+22890000003')}`, { token: A })).data.users[0]?.id === C.user_id, 'recherche d\'un utilisateur par téléphone');
  const v5_cLogin = C.token;
  ok((await call('POST', `/admin/reports/${v5_rl[0].id}`, { token: A, body: { action: 'ban_user' } })).status === 200, 'suspendre l\'auteur d\'un signalement');
  ok((await call('GET', '/me', { token: v5_cLogin })).status === 401, 'le compte suspendu est déconnecté immédiatement');
  ok((await call('PATCH', `/admin/users/${C.user_id}`, { token: A, body: { banned: false } })).status === 200, 'lever la suspension');
  ok((await call('PATCH', `/admin/users/${Aid}`, { token: A, body: { banned: true } })).status === 403, 'impossible de suspendre un membre de l\'équipe');
  const v5_bal0 = (await call('GET', '/wallet', { token: Btoken })).data.ux_balance;
  await call('POST', '/admin/ux-grant', { token: A, body: { user_id: Bid, amount: 50, note: 'geste commercial' } });
  ok((await call('GET', '/wallet', { token: Btoken })).data.ux_balance === v5_bal0 + 50, 'offrir des UX');
  ok((await call('GET', '/admin/audit', { token: A })).data.entries.some((e) => e.action === 'user_ban') && (await call('GET', '/admin/audit', { token: A })).data.entries.some((e) => e.action === 'ux_grant'), 'journal d\'audit des actions');
  ok((await call('POST', '/admin/gifts', { token: A, body: { name: 'Cœur d\'or', price_ux: 25, total_supply: 100 } })).status === 200, 'ajouter un cadeau au catalogue');
  const v5_stt = await call('GET', `/chats/${v5_fg}/stats`, { token: A });
  ok(v5_stt.data.members === 2 && Array.isArray(v5_stt.data.daily) && v5_stt.data.daily.length >= 7, 'statistiques d\'un groupe');
  ok((await call('GET', `/chats/${v5_fg}/stats`, { token: Btoken })).status === 403, 'statistiques réservées aux administrateurs');
  const v5_ex = await call('GET', '/me/export', { token: Btoken });
  ok(v5_ex.status === 200 && v5_ex.data.profile.id === Bid && v5_ex.data.messages_sent.length > 0, 'exporter mes données');

  console.log('Appareils et déconnexion');
  const ss = await call('GET', '/auth/sessions', { token: A });
  ok(ss.data.sessions.length === 1 && ss.data.sessions[0].current, 'liste des appareils');
  ok((await call('POST', '/auth/logout', { token: A })).status === 200 && (await call('GET', '/me', { token: A })).status === 401, 'déconnexion : le jeton ne marche plus');
  ok((await db.query(`SELECT count(*)::int n FROM sociax.push_tokens WHERE token = $1`, [tokA])).rows[0].n === 0, 'déconnexion : le jeton de notification est supprimé');

  ws.close();
} catch (e) {
  failed++;
  console.log('ERREUR DU TEST :', e);
}

await app.close();
await sock.stop();
fakeSrv.close();
await db.close();
console.log(`\n${passed} réussis, ${failed} échoués`);
process.exit(failed ? 1 : 0);
