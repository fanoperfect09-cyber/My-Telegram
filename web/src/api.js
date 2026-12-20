// Communication avec le serveur SOCIAX.
const cfg = (typeof window !== 'undefined' && window.SOCIAX_CONFIG) || {};
export const API = String(cfg.apiUrl || import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

let token = null;
try { token = localStorage.getItem('sx_token'); } catch { /* stockage indisponible */ }
export const getToken = () => token;
export function setToken(t) {
  token = t;
  try { t ? localStorage.setItem('sx_token', t) : localStorage.removeItem('sx_token'); } catch { /* ignoré */ }
}

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const listeners = new Set();
export const onUnauthorized = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

export async function api(method, path, body) {
  let r;
  try {
    r = await fetch(API + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', 'Connexion impossible. Vérifie ta connexion Internet.');
  }
  let data = null;
  try { data = await r.json(); } catch { /* corps vide */ }
  if (!r.ok) {
    if (r.status === 401 && token) listeners.forEach((f) => f());
    throw new ApiError(r.status, data?.error?.code || 'error', data?.error?.message || `Erreur ${r.status}`);
  }
  return data;
}
export const get = (p) => api('GET', p);
export const post = (p, b = {}) => api('POST', p, b);
export const put = (p, b = {}) => api('PUT', p, b);
export const patch = (p, b = {}) => api('PATCH', p, b);
export const del = (p, b) => api('DELETE', p, b);

// Envoi d'un fichier avec barre de progression
export function uploadMedia(file, kind, { onProgress, width, height, duration_ms } = {}) {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({ kind, name: (file.name || 'fichier').slice(0, 200) });
    if (width) q.set('width', width); if (height) q.set('height', height); if (duration_ms) q.set('duration_ms', Math.round(duration_ms));
    const x = new XMLHttpRequest();
    x.open('PUT', `${API}/media?${q}`);
    x.setRequestHeader('authorization', `Bearer ${token}`);
    x.setRequestHeader('content-type', file.type || 'application/octet-stream');
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    x.onload = () => {
      let d = null; try { d = JSON.parse(x.responseText); } catch { /* ignoré */ }
      x.status >= 200 && x.status < 300 ? resolve(d) : reject(new ApiError(x.status, d?.error?.code || 'error', d?.error?.message || 'Envoi impossible'));
    };
    x.onerror = () => reject(new ApiError(0, 'network', 'Connexion perdue pendant l\'envoi'));
    x.send(file);
  });
}

// Les fichiers demandent le jeton : on les télécharge puis on les affiche depuis la mémoire (cache).
const mediaCache = new Map();
export function mediaUrl(id) {
  if (!id) return Promise.resolve(null);
  if (!mediaCache.has(id)) {
    mediaCache.set(id, fetch(`${API}/media/${id}`, { headers: { authorization: `Bearer ${token}` } })
      .then((r) => { if (!r.ok) throw new Error('media'); return r.blob(); })
      .then((b) => URL.createObjectURL(b))
      .catch(() => { mediaCache.delete(id); return null; }));
  }
  return mediaCache.get(id);
}
export const clearMediaCache = () => { for (const p of mediaCache.values()) p.then((u) => u && URL.revokeObjectURL(u)); mediaCache.clear(); };
