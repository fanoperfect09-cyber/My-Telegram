import { API, getToken } from './api.js';

// Connexion temps réel (WebSocket) : reconnexion automatique, ping régulier.
const wsBase = () => (API || window.location.origin).replace(/^http/, 'ws');
const handlers = new Set();
let ws = null, timer = null, ping = null, tries = 0, wanted = false;
export const rt = {
  status: 'off',
  on(fn) { handlers.add(fn); return () => handlers.delete(fn); },
  send(obj) { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; } return false; },
  connect() {
    wanted = true;
    if (ws && ws.readyState <= 1) return;
    clearTimeout(timer);
    try { ws = new WebSocket(`${wsBase()}/ws`); } catch { return schedule(); }
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: getToken() }));
    ws.onmessage = (m) => {
      let d; try { d = JSON.parse(m.data); } catch { return; }
      if (d.type === 'ready') { tries = 0; setStatus('on'); }
      handlers.forEach((h) => { try { h(d); } catch (e) { console.error(e); } });
    };
    ws.onclose = (e) => { clearInterval(ping); setStatus('off'); ws = null; if (wanted && e.code !== 4401) schedule(); };
    ws.onerror = () => {};
    clearInterval(ping);
    ping = setInterval(() => rt.send({ type: 'ping' }), 25000);
  },
  close() { wanted = false; clearTimeout(timer); clearInterval(ping); if (ws) ws.close(); ws = null; setStatus('off'); },
};
function setStatus(s) { rt.status = s; handlers.forEach((h) => h({ type: '_status', status: s })); }
function schedule() { clearTimeout(timer); timer = setTimeout(() => rt.connect(), Math.min(30000, 1000 * 2 ** tries++)); }
if (typeof window !== 'undefined') window.addEventListener('online', () => { if (wanted) { tries = 0; rt.connect(); } });
