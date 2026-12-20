import { useSyncExternalStore } from 'react';
import { get, post, patch, getState, toast, bus } from './store.js';

// Appels de groupe et directs : chaque personne qui parle est reliée directement aux autres (WebRTC).
// Le serveur relaie seulement les messages de connexion. Audio uniquement.
let S = { call: null, participants: [], muted: false, speaker: true, busy: false };
const subs = new Set();
const set = (p) => { S = { ...S, ...p }; subs.forEach((f) => f()); };
export const useGroupCall = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => S);

const peers = new Map();        // user_id -> { pc, audio, queue }
let local = null, ice = [];

const meId = () => getState().me.id;
const signal = (to, data) => post(`/group-calls/${S.call.id}/signal`, { to_user_id: to, data }).catch(() => {});

function makePeer(uid, initiator) {
  const pc = new RTCPeerConnection({ iceServers: ice });
  const audio = document.createElement('audio');
  audio.autoplay = true; audio.style.display = 'none'; document.body.appendChild(audio);
  const p = { pc, audio, queue: [], ready: false };
  peers.set(uid, p);
  if (local) local.getTracks().forEach((t) => pc.addTrack(t, local));
  else if (initiator) pc.addTransceiver('audio', { direction: 'recvonly' });
  pc.onicecandidate = (e) => { if (e.candidate) signal(uid, { candidate: e.candidate }); };
  pc.ontrack = (e) => { audio.srcObject = e.streams[0]; audio.play?.().catch(() => {}); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') closePeer(uid); };
  return p;
}
function closePeer(uid) {
  const p = peers.get(uid); if (!p) return;
  p.pc.close(); p.audio.srcObject = null; p.audio.remove(); peers.delete(uid);
}
async function connect(uid) {
  const p = makePeer(uid, true);
  await p.pc.setLocalDescription(await p.pc.createOffer());
  signal(uid, { sdp: p.pc.localDescription });
}
async function onSignal(from, data) {
  if (!S.call) return;
  let p = peers.get(from);
  if (data.sdp) {
    if (data.sdp.type === 'offer') {
      if (p) closePeer(from);
      p = makePeer(from, false);
      await p.pc.setRemoteDescription(data.sdp);
      p.ready = true; for (const c of p.queue) await p.pc.addIceCandidate(c).catch(() => {}); p.queue = [];
      await p.pc.setLocalDescription(await p.pc.createAnswer());
      signal(from, { sdp: p.pc.localDescription });
    } else if (p) {
      await p.pc.setRemoteDescription(data.sdp);
      p.ready = true; for (const c of p.queue) await p.pc.addIceCandidate(c).catch(() => {}); p.queue = [];
    }
  } else if (data.candidate && p) {
    if (p.ready) await p.pc.addIceCandidate(data.candidate).catch(() => {}); else p.queue.push(data.candidate);
  }
}

async function enter(call, parts) {
  const self = parts.find((p) => p.user_id === meId());
  let speaker = !!self?.can_speak;
  try { ice = (await get('/calls/ice-servers')).ice_servers; } catch { ice = []; }
  local = null;
  if (speaker) {
    try { local = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { toast('Micro indisponible : tu écoutes seulement', 'error'); speaker = false; }
  }
  set({ call, participants: parts, muted: false, speaker, busy: false });
  for (const p of parts) if (p.user_id !== meId() && (p.can_speak || speaker)) await connect(p.user_id).catch(() => {});
}
function cleanup() {
  for (const uid of [...peers.keys()]) closePeer(uid);
  local?.getTracks().forEach((t) => t.stop()); local = null;
  set({ call: null, participants: [], muted: false, busy: false });
}

export async function startGroupCall(chatId, opts = {}) {
  if (S.call) return toast('Tu es déjà dans un appel');
  set({ busy: true });
  try { const r = await post(`/chats/${chatId}/group-call`, opts); await enter(r.call, r.participants); } catch (e) { set({ busy: false }); throw e; }
}
export async function joinGroupCall(callId) {
  if (S.call) return toast('Tu es déjà dans un appel');
  set({ busy: true });
  try { const r = await post(`/group-calls/${callId}/join`); await enter(r.call, r.participants); } catch (e) { set({ busy: false }); throw e; }
}
export async function leaveGroupCall() { const id = S.call?.id; cleanup(); if (id) await post(`/group-calls/${id}/leave`).catch(() => {}); }
export async function endGroupCall() { const id = S.call?.id; cleanup(); if (id) await post(`/group-calls/${id}/end`).catch(() => {}); }
export function toggleMute() {
  const muted = !S.muted; local?.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  set({ muted }); patch(`/group-calls/${S.call.id}/me`, { is_muted: muted }).catch(() => {});
}
export const raiseHand = (on) => patch(`/group-calls/${S.call.id}/me`, { hand_raised: on }).catch(() => {});
export const giveFloor = (uid, can) => patch(`/group-calls/${S.call.id}/participants/${uid}`, { can_speak: can }).catch((e) => toast(e.message, 'error'));

bus.addEventListener('rt', async (ev) => {
  const d = ev.detail;
  if (!d.type.startsWith('groupcall.') || !S.call || d.call_id !== S.call.id) return;
  if (d.type === 'groupcall.signal') onSignal(d.from_user_id, d.data);
  else if (d.type === 'groupcall.joined') set({ participants: [...S.participants.filter((p) => p.user_id !== d.user.user_id), d.user] });
  else if (d.type === 'groupcall.left') { closePeer(d.user_id); set({ participants: S.participants.filter((p) => p.user_id !== d.user_id) }); }
  else if (d.type === 'groupcall.ended') { cleanup(); toast('L\'appel est terminé'); }
  else if (d.type === 'groupcall.state') {
    const wasSpeaker = S.speaker;
    set({ participants: S.participants.map((p) => (p.user_id === d.user_id ? { ...p, ...(({ type, call_id, user_id, ...r }) => r)(d) } : p)) });
    if (d.user_id === meId() && d.can_speak !== undefined && d.can_speak !== wasSpeaker) {      // la parole change : on se reconnecte proprement
      const id = S.call.id; cleanup(); await post(`/group-calls/${id}/leave`).catch(() => {}); joinGroupCall(id).catch(() => {});
    }
  }
});
