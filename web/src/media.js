import { mediaUrl } from './api.js';

export async function downloadMedia(id, name) {
  const url = await mediaUrl(id);
  if (!url) return;
  const a = document.createElement('a');
  a.href = url; a.download = name || 'fichier'; document.body.appendChild(a); a.click(); a.remove();
}

// Dimensions d'une image ou durée d'une vidéo, avant l'envoi (pour afficher le bon cadre tout de suite)
export function probe(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const done = (r) => { URL.revokeObjectURL(url); resolve(r); };
    if (file.type.startsWith('image/')) { const i = new Image(); i.onload = () => done({ width: i.naturalWidth, height: i.naturalHeight }); i.onerror = () => done({}); i.src = url; }
    else if (file.type.startsWith('video/') || file.type.startsWith('audio/')) {
      const v = document.createElement(file.type.startsWith('video/') ? 'video' : 'audio'); v.preload = 'metadata';
      v.onloadedmetadata = () => done({ width: v.videoWidth || undefined, height: v.videoHeight || undefined, duration_ms: isFinite(v.duration) ? v.duration * 1000 : undefined });
      v.onerror = () => done({}); v.src = url;
    } else done({});
    setTimeout(() => done({}), 4000);
  });
}
export const kindOfFile = (f) => (f.type.startsWith('image/') ? (f.type === 'image/gif' ? 'gif' : 'photo') : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : 'document');
