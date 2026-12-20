import { rt } from './realtime.js';
import { get, getToken } from './api.js';
import { getState, setState, toast, userOf } from './store.js';

// Appels audio/vidéo : le serveur ne fait que relayer la mise en relation, le son/l'image passent en direct (WebRTC).
let pc = null, local = null, ringTimer = null, ring = null, pending = [], diag = [], iceServers = null, t0 = 0;
const log = (s) => { diag.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`); if (diag.length > 200) diag.shift(); };
const call = () => getState().call;
const set = (p) => setState({ call: p ? { ...(call() || {}), ...p } : null });
export const callMedia = { local: null, remote: null };

function startRing(out) {
  stopRing();
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const beep = () => { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = out ? 425 : 520; g.gain.value = 0.06; o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (out ? 1 : 0.4)); };
    beep(); ring = { ctx, id: setInterval(beep, out ? 3000 : 1200) };
  } catch { /* son indisponible */ }
}
function stopRing() { if (ring) { clearInterval(ring.id); ring.ctx.close().catch(() => {}); ring = null; } }

async function ice() {
  if (!iceServers) { try { iceServers = (await get('/calls/ice-servers')).ice_servers; } catch { iceServers = [{ urls: 'stun:stun.l.google.com:19302' }]; } }
  return iceServers;
}
async function media(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Ton navigateur ne permet pas les appels (utilise HTTPS).');
  try { return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { facingMode: 'user' } : false }); }
  catch { throw new Error(video ? 'Autorise la caméra et le micro pour appeler.' : 'Autorise le micro pour appeler.'); }
}
async function makePc(callId, video) {
  pc = new RTCPeerConnection({ iceServers: await ice() });
  const remote = new MediaStream();
  callMedia.remote = remote; callMedia.local = local;
  local.getTracks().forEach((t) => pc.addTrack(t, local));
  pc.ontrack = (e) => { e.streams[0]?.getTracks().forEach((t) => remote.addTrack(t)); if (!e.streams[0]) remote.addTrack(e.track); set({ tick: Date.now() }); };
  pc.onicecandidate = (e) => { if (e.candidate) rt.send({ type: 'call.signal', call_id: callId, data: { candidate: e.candidate } }); };
  pc.oniceconnectionstatechange = () => log(`ice ${pc?.iceConnectionState}`);
  pc.onconnectionstatechange = () => {
    log(`conn ${pc?.connectionState}`);
    if (pc?.connectionState === 'connected') set({ phase: 'active', since: call()?.since || Date.now() });
    if (pc?.connectionState === 'failed') { toast('La connexion de l\'appel a échoué', 'error'); hangup(); }
  };
}
async function flushPending() { const q = pending; pending = []; for (const c of q) { try { await pc.addIceCandidate(c); } catch { /* ignoré */ } } }
function cleanup() {
  stopRing(); clearTimeout(ringTimer);
  local?.getTracks().forEach((t) => t.stop()); local = null; callMedia.local = callMedia.remote = null;
  try { pc?.close(); } catch { /* ignoré */ } pc = null; pending = [];
}
function end(info) {
  const c = call();
  if (c?.id) rt.send({ type: 'call.diagnostics', call_id: c.id, data: { log: diag.slice(-120), ua: navigator.userAgent.slice(0, 120) } });
  cleanup();
  set({ phase: 'ended', note: info });
  setTimeout(() => { if (call()?.phase === 'ended') set(null); }, 2200);
}

export async function startCall(peerId, video) {
  if (call()) return toast('Un appel est déjà en cours', 'error');
  t0 = Date.now(); diag = [];
  try {
    userOf(peerId);
    set({ phase: 'calling', peer: peerId, video, out: true, id: null, mic: true, cam: video });
    local = await media(video);
    startRing(true);
    await makePc('pending', video);
    const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
    const cid = Math.random().toString(36).slice(2);
    set({ cid });
    rt.send({ type: 'call.invite', callee_id: peerId, is_video: !!video, client_call_id: cid, offer: { type: offer.type, sdp: offer.sdp } });
    log('invite envoyée');
    ringTimer = setTimeout(() => { if (call()?.phase === 'calling') hangup(); }, 60000);
  } catch (e) { cleanup(); set(null); toast(e.message, 'error'); }
}
export async function acceptCall() {
  const c = call(); if (!c || c.phase !== 'incoming') return;
  stopRing();
  try {
    set({ phase: 'connecting' });
    local = await media(c.video);
    await makePc(c.id, c.video);
    if (c.offer) {
      await pc.setRemoteDescription(c.offer);
      await flushPending();
      const ans = await pc.createAnswer(); await pc.setLocalDescription(ans);
      rt.send({ type: 'call.accept', call_id: c.id, answer: { type: ans.type, sdp: ans.sdp } });
      log('réponse envoyée');
    } else { rt.send({ type: 'call.decline', call_id: c.id }); throw new Error('Appel incompatible'); }
  } catch (e) { rt.send({ type: 'call.decline', call_id: c.id }); cleanup(); set(null); toast(e.message, 'error'); }
}
export function declineCall() { const c = call(); if (c?.id) rt.send({ type: 'call.decline', call_id: c.id }); cleanup(); set(null); }
export function hangup() {
  const c = call(); if (!c) return;
  if (c.id) rt.send({ type: 'call.hangup', call_id: c.id });
  end('Appel terminé');
}
export function toggleMic() { const on = !call().mic; local?.getAudioTracks().forEach((t) => (t.enabled = on)); set({ mic: on }); }
export function toggleCam() { const on = !call().cam; local?.getVideoTracks().forEach((t) => (t.enabled = on)); set({ cam: on }); }

rt.on(async (d) => {
  if (!d.type?.startsWith('call.')) return;
  const c = call();
  try {
    switch (d.type) {
      case 'call.created': if (c?.out && c.phase !== 'ended') set({ id: d.call_id }); else rt.send({ type: 'call.hangup', call_id: d.call_id }); break;
      case 'call.ringing': if (c?.out) set({ id: d.call_id, ringing: true }); break;
      case 'call.incoming':
        if (c) return;                                              // déjà en appel : le serveur gère l'occupé
        t0 = Date.now(); diag = [];
        userOf(d.caller_id);
        set({ phase: 'incoming', id: d.call_id, peer: d.caller_id, video: d.is_video, offer: d.offer, out: false, mic: true, cam: d.is_video });
        startRing(false);
        if (document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification('Appel entrant SOCIAX', { body: 'Ouvre SOCIAX pour répondre', tag: 'call', icon: '/favicon.svg' });
        break;
      case 'call.accepted':
        if (c?.id === d.call_id && pc && d.answer) { stopRing(); clearTimeout(ringTimer); set({ phase: 'connecting' }); await pc.setRemoteDescription(d.answer); await flushPending(); log('réponse reçue'); }
        break;
      case 'call.signal':
        if (c?.id !== d.call_id || !d.data?.candidate) break;
        if (pc?.remoteDescription) { try { await pc.addIceCandidate(d.data.candidate); } catch { /* ignoré */ } } else pending.push(d.data.candidate);
        break;
      case 'call.state': if (c?.id === d.call_id && d.state === 'accepted' && !c.out && c.phase === 'incoming') { stopRing(); set(null); } break;
      case 'call.ended':
        if (c && (c.id === d.call_id || !c.id)) {
          const why = { declined: 'Appel refusé', missed: 'Pas de réponse', busy: 'Occupé', failed: 'Appel échoué' }[d.state];
          end(why || 'Appel terminé');
        }
        break;
      case 'call.error':
        if (c?.out && !c.id) { cleanup(); set(null); toast({ callee_busy: 'La personne est occupée', blocked: 'Appel impossible', not_allowed: 'Appel non autorisé' }[d.code] || 'Appel impossible', 'error'); }
        break;
      default: break;
    }
  } catch (e) { log(`erreur ${e.message}`); }
});
void getToken;
