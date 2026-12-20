import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';

const scrypt = promisify(crypto.scrypt);

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
export const newToken = () => 'sx_' + crypto.randomBytes(32).toString('base64url');
export const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

// Empreinte du code SMS : le code lui-même n'est jamais stocké.
export const codeHash = (phone, code) =>
  crypto.createHmac('sha256', config.codePepper).update(`${phone}:${code}`).digest();

export const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

// Mot de passe de la validation en deux étapes : scrypt avec sel aléatoire.
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function checkPassword(pw, stored) {
  const [alg, s, k] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const key = await scrypt(pw, Buffer.from(s, 'base64'), 64);
  return safeEqual(key, Buffer.from(k, 'base64'));
}

// Petit limiteur en mémoire (par clé) : « max » demandes par « windowMs ».
export function limiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, windowMs).unref();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
    h.n += 1;
    return h.n <= max;
  };
}
