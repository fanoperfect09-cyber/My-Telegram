export const fullName = (u) => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Utilisateur' : '');
export const initials = (s) => (String(s || '?').trim().split(/\s+/).slice(0, 2).map((w) => [...w][0]).join('') || '?').toUpperCase();
const COLORS = ['#e17076', '#7bc862', '#e5ca77', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774'];
export const colorOf = (id) => COLORS[Math.abs(Number(id) || 0) % COLORS.length];
export const timeOf = (d) => new Date(d).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
export function dayLabel(d) {
  const x = new Date(d), n = new Date();
  const same = (a, b) => a.toDateString() === b.toDateString();
  if (same(x, n)) return "Aujourd'hui";
  const y = new Date(n); y.setDate(n.getDate() - 1);
  if (same(x, y)) return 'Hier';
  return x.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', ...(x.getFullYear() !== n.getFullYear() ? { year: 'numeric' } : {}) });
}
export function listTime(d) {
  if (!d) return '';
  const x = new Date(d), n = new Date();
  if (x.toDateString() === n.toDateString()) return timeOf(x);
  if (n - x < 6 * 86400e3) return x.toLocaleDateString('fr-FR', { weekday: 'short' });
  return x.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' });
}
export function lastSeen(d) {
  if (!d) return 'récemment';
  const m = (Date.now() - new Date(d)) / 60000;
  if (m < 1) return 'à l\'instant';
  if (m < 60) return `il y a ${Math.floor(m)} min`;
  if (m < 1440) return `aujourd'hui à ${timeOf(d)}`;
  return new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}
export const fmtSize = (b) => (b < 1024 ? `${b} o` : b < 1048576 ? `${(b / 1024).toFixed(0)} Ko` : `${(b / 1048576).toFixed(1)} Mo`);
export const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
export const KIND_LABEL = { photo: 'Photo', video: 'Vidéo', round_video: 'Message vidéo', audio: 'Audio', voice: 'Message vocal', document: 'Fichier', sticker: 'Autocollant', gif: 'GIF', poll: 'Sondage', contact: 'Contact', location: 'Position', service: 'Service' };
export const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
