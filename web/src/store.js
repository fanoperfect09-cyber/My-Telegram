import { useSyncExternalStore } from 'react';
import { get, post, put, patch, del, getToken, setToken, onUnauthorized, clearMediaCache, mediaUrl } from './api.js';
import { rt } from './realtime.js';
import { fullName } from './util.js';

// État global de l'application (un petit « store » sans bibliothèque).
const state = {
  booted: false, me: null, chats: [], messages: {}, users: {}, typing: {}, folders: [], stories: [], wsOn: false,
  openChatId: null, toasts: [], theme: localStorage.getItem('sx_theme') || 'auto', call: null, view: null,
};
const subs = new Set();
const emit = () => subs.forEach((f) => f());
export const getState = () => state;
export function setState(p) { Object.assign(state, typeof p === 'function' ? p(state) : p); emit(); }
export function useStore(sel) { return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => sel(state)); }

export function toast(text, kind = 'info') {
  const id = Math.random().toString(36).slice(2);
  setState({ toasts: [...state.toasts, { id, text, kind }] });
  setTimeout(() => setState({ toasts: state.toasts.filter((t) => t.id !== id) }), 4500);
}
export const errText = (e) => e?.message || 'Une erreur est survenue';

// ---------- thème ----------
export function applyTheme(t = state.theme) {
  const dark = t === 'dark' || (t === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
export function setTheme(t) { localStorage.setItem('sx_theme', t); setState({ theme: t }); applyTheme(t); }

// ---------- utilisateurs (cache) ----------
const fetching = new Set();
export function rememberUsers(list) {
  const users = { ...state.users };
  for (const u of list) if (u?.id) users[u.id] = { ...users[u.id], ...u };
  setState({ users });
}
export function userOf(id) {
  if (!id) return null;
  const u = state.users[id];
  if (!u && !fetching.has(id)) {
    fetching.add(id);
    get(`/users/${id}`).then((r) => rememberUsers([r.user])).catch(() => {}).finally(() => fetching.delete(id));
  }
  return u || null;
}
export const useUser = (id) => useStore((s) => s.users[id] || (userOf(id), null));

// ---------- démarrage / déconnexion ----------
export async function boot() {
  applyTheme();
  if (!getToken()) return setState({ booted: true });
  try {
    const r = await get('/me');
    setState({ me: r.user });
    rememberUsers([r.user]);
    await Promise.all([loadChats(), loadFolders(), loadStories()]);
    rt.connect();
  } catch (e) {
    if (e.status === 401) setToken(null);
  }
  setState({ booted: true });
}
export async function afterLogin(token) {
  setToken(token);
  setState({ booted: false });
  await boot();
}
export async function logout(remote = true) {
  if (remote && getToken()) { try { await post('/auth/logout'); } catch { /* déjà déconnecté */ } }
  rt.close(); setToken(null); clearMediaCache();
  setState({ me: null, chats: [], messages: {}, users: {}, typing: {}, folders: [], stories: [], openChatId: null, call: null, view: null });
}
onUnauthorized(() => logout(false));

// ---------- discussions ----------
const chatTime = (c) => (c.last_message ? new Date(c.last_message.sent_at).getTime() : 0);
export const sortChats = (list) => [...list].sort((a, b) => (b.pinned - a.pinned) || (chatTime(b) - chatTime(a)) || (b.id - a.id));
export async function loadChats() {
  const r = await get('/chats');
  rememberUsers(r.chats.filter((c) => c.peer_id).map((c) => ({ id: c.peer_id, first_name: c.title, username: c.username, avatar_media_id: c.photo_media_id, is_verified: c.verified })));
  setState({ chats: sortChats(r.chats) });
}
export async function loadFolders() { try { setState({ folders: (await get('/folders')).folders }); } catch { /* ignoré */ } }
export async function loadStories() { try { setState({ stories: (await get('/stories')).groups }); } catch { /* ignoré */ } }
export const chatOf = (id) => state.chats.find((c) => c.id === id);
function patchChat(id, fn) { setState({ chats: sortChats(state.chats.map((c) => (c.id === id ? { ...c, ...fn(c) } : c))) }); }

export function mergeMessages(list, incoming) {
  const map = new Map(list.map((m) => [m.id, m]));
  for (const m of incoming) map.set(m.id, { ...map.get(m.id), ...m });
  return [...map.values()].sort((a, b) => (a.id < 0 || b.id < 0 ? (a.id < 0) - (b.id < 0) || b.id - a.id : a.id - b.id));
}
function setMsgs(chatId, fn) {
  const cur = state.messages[chatId] || { list: [], loaded: false, hasMore: true };
  setState({ messages: { ...state.messages, [chatId]: { ...cur, ...fn(cur) } } });
}

export async function openChat(id) {
  setState({ openChatId: id });
  if (id == null) return;
  const m = state.messages[id];
  if (!m?.loaded) await loadMessages(id);
  else resyncChat(id);
  markRead(id);
}
async function loadMessages(id) {
  try {
    const r = await get(`/chats/${id}/messages?limit=50`);
    rememberSenders(r.messages);
    setMsgs(id, () => ({ list: mergeMessages([], r.messages), loaded: true, hasMore: r.messages.length === 50 }));
  } catch (e) { toast(errText(e), 'error'); }
}
async function resyncChat(id) {
  try {
    const r = await get(`/chats/${id}/messages?limit=50`);
    rememberSenders(r.messages);
    setMsgs(id, (c) => ({ list: mergeMessages(c.list, r.messages) }));
  } catch { /* ignoré */ }
}
function rememberSenders(msgs) { for (const m of msgs) if (m.sender_id) userOf(m.sender_id); }
export async function loadOlder(id) {
  const cur = state.messages[id];
  const first = cur?.list.find((m) => m.id > 0);
  if (!cur || !cur.hasMore || !first) return;
  setMsgs(id, () => ({ hasMore: false }));
  try {
    const r = await get(`/chats/${id}/messages?before=${first.id}&limit=50`);
    rememberSenders(r.messages);
    setMsgs(id, (c) => ({ list: mergeMessages(c.list, r.messages), hasMore: r.messages.length === 50 }));
  } catch { setMsgs(id, () => ({ hasMore: true })); }
}
export async function markRead(id) {
  const c = chatOf(id);
  if (!c || !c.last_message || document.hidden) return;
  if (c.unread > 0 || c.last_read_message_id < c.last_message.id || c.marked_unread) {
    patchChat(id, () => ({ unread: 0, last_read_message_id: c.last_message.id, marked_unread: false }));
    try { await post(`/chats/${id}/read`, { max_id: c.last_message.id }); } catch { /* ignoré */ }
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.openChatId) markRead(state.openChatId); });

let tmp = 0;
// Envoi avec affichage immédiat (le message apparaît grisé, puis se confirme)
export async function sendMessage(chatId, body, extra = {}) {
  const id = --tmp;
  const pending = { id, chat_id: chatId, sender_id: state.me.id, sent_at: new Date().toISOString(), kind: body.kind || 'text', text: body.text ?? null, media_id: body.media_id || null, reply_to_id: body.reply_to_id || null, pending: true, reactions: [], ...extra };
  setMsgs(chatId, (c) => ({ list: mergeMessages(c.list, [pending]) }));
  try {
    const r = await post(`/chats/${chatId}/messages`, body);
    setMsgs(chatId, (c) => ({ list: mergeMessages(c.list.filter((m) => m.id !== id), [r.message]) }));
    applyNewMessage(r.message, true);
    return r.message;
  } catch (e) {
    setMsgs(chatId, (c) => ({ list: c.list.map((m) => (m.id === id ? { ...m, pending: false, failed: true, error: errText(e) } : m)) }));
    toast(errText(e), 'error');
    return null;
  }
}
export function patchMessage(chatId, id, p) { setMsgs(chatId, (c) => ({ list: c.list.map((m) => (m.id === id ? { ...m, ...p } : m)) })); }
export function dropFailed(chatId, id) { setMsgs(chatId, (c) => ({ list: c.list.filter((m) => m.id !== id) })); }

function applyNewMessage(m, mine) {
  const c = chatOf(m.chat_id);
  if (!c) { loadChats(); return; }
  const viewing = state.openChatId === m.chat_id && !document.hidden;
  patchChat(m.chat_id, (x) => ({
    last_message: { id: m.id, sender_id: m.sender_id, sent_at: m.sent_at, kind: m.kind, text: m.text?.slice(0, 200) ?? null, deleted: false },
    last_message_id: m.id,
    unread: mine || viewing ? 0 : (x.unread || 0) + 1,
    ...(mine ? { last_read_message_id: m.id } : {}),
  }));
  if (!mine && viewing) markRead(m.chat_id);
}

// ---------- temps réel ----------
const typingTimers = {};
rt.on(async (d) => {
  if (d.type === '_status' || d.type === 'ready') {
    const on = rt.status === 'on';
    if (on !== state.wsOn) { setState({ wsOn: on }); if (on && state.me) { loadChats(); loadStories(); if (state.openChatId) resyncChat(state.openChatId); } }
    return;
  }
  if (d.type === 'typing') {
    const t = { ...state.typing, [d.chat_id]: { ...(state.typing[d.chat_id] || {}), [d.user_id]: Date.now() } };
    setState({ typing: t });
    clearTimeout(typingTimers[`${d.chat_id}:${d.user_id}`]);
    typingTimers[`${d.chat_id}:${d.user_id}`] = setTimeout(() => {
      const cur = { ...(state.typing[d.chat_id] || {}) }; delete cur[d.user_id];
      setState({ typing: { ...state.typing, [d.chat_id]: cur } });
    }, 5000);
    return;
  }
  if (/^(groupcall|secret)\./.test(d.type) || d.type === 'bot.inline_results') { bus.dispatchEvent(new CustomEvent('rt', { detail: d })); return; }
  if (d.type === 'bot.callback_answer') { if (d.text) { d.show_alert ? alert(d.text) : toast(d.text); } return; }
  if (d.type !== 'event') return;
  const cid = d.chat_id;
  switch (d.event) {
    case 'new_message': {
      if (!d.message) return;
      const mine = d.message.sender_id === state.me?.id;
      if (state.messages[cid]) setMsgs(cid, (c) => ({ list: mergeMessages(c.list, [d.message]) }));
      if (d.message.sender_id) userOf(d.message.sender_id);
      applyNewMessage(d.message, mine);
      if (!mine) notify(d.message);
      break;
    }
    case 'edit_message': case 'poll_update': case 'reaction': {
      if (!state.messages[cid]) break;
      const ids = (d.message_ids || []).map(Number);
      for (const id of ids) {
        try { const r = await get(`/chats/${cid}/messages?after=${id - 1}&limit=1`); const m = r.messages[0]; if (m && m.id === id) setMsgs(cid, (c) => ({ list: mergeMessages(c.list, [m]) })); } catch { /* ignoré */ }
      }
      if (d.event === 'edit_message') patchChat(cid, (c) => (c.last_message && ids.includes(c.last_message.id) && d.message ? { last_message: { ...c.last_message, text: d.message.text?.slice(0, 200) } } : {}));
      break;
    }
    case 'delete_messages': {
      const ids = new Set((d.message_ids || []).map(Number));
      setMsgs(cid, (c) => ({ list: c.list.map((m) => (ids.has(m.id) ? { ...m, deleted: true, text: null, media_id: null, poll: undefined } : m)) }));
      patchChat(cid, (c) => (c.last_message && ids.has(c.last_message.id) ? { last_message: { ...c.last_message, deleted: true, text: null } } : {}));
      break;
    }
    case 'read':
      if (d.actor_id !== state.me?.id) patchChat(cid, () => ({ peer_read: d.payload?.max_id }));
      break;
    default: loadChats();
  }
});

function notify(m) {
  const c = chatOf(m.chat_id);
  if (!document.hidden || !c || (c.muted_until && new Date(c.muted_until) > new Date())) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const sender = userOf(m.sender_id);
  const n = new Notification(c.type === 'private' ? c.title : `${c.title}`, { body: `${c.type !== 'private' && sender ? fullName(sender) + ' : ' : ''}${m.text || '📎'}`, tag: `chat-${m.chat_id}`, icon: '/favicon.svg' });
  n.onclick = () => { window.focus(); openChat(m.chat_id); n.close(); };
}

export function sendTyping(chatId) { const now = Date.now(); if (now - (sendTyping.t || 0) > 3000) { sendTyping.t = now; rt.send({ type: 'typing', chat_id: chatId }); } }

// ---------- actions courantes ----------
export async function openPrivateChat(userId) {
  const r = await post('/chats/private', { user_id: userId });
  await loadChats();
  openChat(r.chat_id);
  return r.chat_id;
}
export async function chatSetting(id, body) { patchChat(id, () => ({ ...body })); await patch(`/chats/${id}/settings`, body); await loadChats(); }
export { get, post, put, patch, del, mediaUrl };

export const bus = new EventTarget();
export function ingestMessages(chatId, msgs) { setMsgs(chatId, (c) => ({ list: mergeMessages(c.list, msgs) })); }
