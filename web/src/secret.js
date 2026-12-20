// Chiffrement des chats secrets, fait ICI, dans le navigateur : la clé privée ne quitte jamais cet appareil.
// ECDH P-256 pour s'accorder sur une clé commune, puis AES-GCM 256 bits pour chaque message.
const subtle = crypto.subtle;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function newKeyPair() {
  const k = await subtle.generateKey(ECDH, true, ['deriveKey']);
  return { pub: b64u(await subtle.exportKey('raw', k.publicKey)), priv: await subtle.exportKey('jwk', k.privateKey) };
}
export const saveKey = (id, priv) => localStorage.setItem(`sx_sk_${id}`, JSON.stringify(priv));
export const loadKey = (id) => { try { return JSON.parse(localStorage.getItem(`sx_sk_${id}`)); } catch { return null; } };
export const forgetKey = (id) => localStorage.removeItem(`sx_sk_${id}`);

export async function deriveKey(privJwk, otherPub) {
  const priv = await subtle.importKey('jwk', privJwk, ECDH, false, ['deriveKey']);
  const pub = await subtle.importKey('raw', unb64u(otherPub), ECDH, false, []);
  return subtle.deriveKey({ name: 'ECDH', public: pub }, priv, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function encrypt(key, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { ciphertext: b64u(await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text))), iv: b64u(iv) };
}
export async function decrypt(key, m) {
  try { return new TextDecoder().decode(await subtle.decrypt({ name: 'AES-GCM', iv: unb64u(m.iv) }, key, unb64u(m.ciphertext))); } catch { return null; }
}
// Empreinte à comparer en vrai (de vive voix) pour s'assurer que personne ne s'est glissé entre vous deux
export async function fingerprint(pubA, pubB) {
  const h = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode([pubA, pubB].sort().join('|'))));
  return [...h.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('').match(/.{4}/g).join(' ');
}
