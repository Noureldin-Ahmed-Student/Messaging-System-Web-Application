/*
 * Mobile web client. Everything the grading sheet asks of a client lives here:
 *  - Protocol A (HTTP/REST): login, conversation list, history/sync, and a send fallback.
 *  - Protocol B (STOMP over WebSocket): live send + live delivery.
 *  - Offline: unsent messages wait in a local outbox and are retried with the SAME clientMessageId,
 *    so the server stores them exactly once. After a reconnect the client asks the server for
 *    everything after its last known serverSequence, so nothing is lost and nothing is shown twice.
 */
(function () {
  'use strict';

  // ---------- tiny helpers ------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full/blocked */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };
  const fmtTime = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };

  // presentation only: deterministic avatar hue from a name, so every user keeps one color
  function setAvatar(el, name) {
    const label = name || '#';
    let h = 0; for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) >>> 0;
    h %= 360;
    el.textContent = label.charAt(0);
    el.style.background = 'linear-gradient(135deg, hsl(' + h + ',62%,52%), hsl(' + ((h + 45) % 360) + ',68%,42%))';
    el.style.boxShadow = 'inset 0 1px 0 rgba(255,255,255,.25), 0 4px 14px hsla(' + h + ',70%,50%,.35)';
  }
  function avatarEl(name, cls) {
    const a = document.createElement('span');
    a.className = 'avatar' + (cls ? ' ' + cls : '');
    setAvatar(a, name);
    return a;
  }

  // ---------- presentation: lighting and motion (no protocol logic in this block) ----------
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // click ripple on every button (buttons are static elements; the ripple span removes itself)
  document.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('button') : null;
    if (!b || b.disabled || reduceMotion) return;
    const r = b.getBoundingClientRect(), d = Math.max(r.width, r.height) * 1.7;
    const x = e.detail === 0 ? r.width / 2 : e.clientX - r.left;    // keyboard "clicks" carry no coordinates
    const y = e.detail === 0 ? r.height / 2 : e.clientY - r.top;
    const s = document.createElement('span');
    s.className = 'ripple';
    s.style.cssText = 'width:' + d + 'px;height:' + d + 'px;left:' + (x - d / 2) + 'px;top:' + (y - d / 2) + 'px';
    b.appendChild(s);
    setTimeout(() => s.remove(), 700);
  });

  // login card: a spotlight that follows the mouse, plus a slight 3D tilt (mouse only)
  const authCard = document.querySelector('#auth .card');
  authCard.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    const r = authCard.getBoundingClientRect();
    authCard.style.setProperty('--mx', (e.clientX - r.left) + 'px');
    authCard.style.setProperty('--my', (e.clientY - r.top) + 'px');
    if (reduceMotion) return;
    const ry = ((e.clientX - r.left) / r.width - .5) * 6, rx = ((e.clientY - r.top) / r.height - .5) * -6;
    authCard.style.transform = 'rotateX(' + rx.toFixed(2) + 'deg) rotateY(' + ry.toFixed(2) + 'deg)';
  });
  authCard.addEventListener('pointerleave', () => { authCard.style.transform = ''; });

  // composer: the paper plane "launches" when a message goes out.
  // Registered before the real submit handler, so it still sees the text before that handler clears it.
  $('composer').addEventListener('submit', () => {
    if (reduceMotion || !$('text').value.trim() || !activeId) return;
    const f = $('composer');
    f.classList.remove('sent'); void f.offsetWidth; f.classList.add('sent');
  });

  // ---------- state --------------------------------------------------------------------------
  let session = store.get('msg.session');          // { token, userId, username }
  let convs = new Map();                           // id -> { id, type, name, participantIds, lastMessageAt, lastSeq, messages: Map(seq -> msg), unread }
  let pending = [];                                // [{ clientMessageId, conversationId, content, createdAt, error }]
  const users = new Map();                         // userId -> display name
  let activeId = null;
  let stomp = null;
  let live = false;
  const subscribed = new Set();
  const syncing = new Set();
  let flushing = false;
  let timers = [];
  let seenMsgs = new Set();                        // presentation: keys of bubbles currently painted
  let paintAll = true;                             // presentation: a conversation's first paint never animates
  let hadEmptyMsg = false;                         // presentation: was the "no messages" hint already painted
  const seenConvs = new Set();                     // presentation: conversation rows already painted
  const unreadSeen = new Map();                    // presentation: last unread count painted per conversation
  let emptyListSeen = false;                       // presentation: was the "no conversations" hint already painted
  let titleConv;                                   // presentation: conversation whose title is shown in the header

  const cacheKey = () => 'msg.cache.' + session.userId;

  function saveCache() {
    const out = { pending, convs: {} };
    for (const c of convs.values()) {
      const msgs = Array.from(c.messages.values()).sort((a, b) => a.serverSequence - b.serverSequence).slice(-200);
      out.convs[c.id] = { id: c.id, type: c.type, name: c.name, participantIds: c.participantIds,
        lastMessageAt: c.lastMessageAt, lastSeq: c.lastSeq, messages: msgs };
    }
    store.set(cacheKey(), out);
  }

  function loadCache() {
    const cache = store.get(cacheKey());
    if (!cache) return;
    pending = cache.pending || [];
    for (const raw of Object.values(cache.convs || {})) {
      const c = ensureConv(raw);
      c.lastSeq = raw.lastSeq || 0;
      for (const m of raw.messages || []) c.messages.set(m.serverSequence, m);
    }
  }

  function ensureConv(info) {
    let c = convs.get(info.id);
    if (!c) {
      c = { id: info.id, type: info.type, name: info.name, participantIds: info.participantIds || [],
        lastMessageAt: info.lastMessageAt, lastSeq: 0, messages: new Map(), unread: 0 };
      convs.set(c.id, c);
    } else {
      c.name = info.name; c.type = info.type;
      c.participantIds = info.participantIds || c.participantIds;
      if (info.lastMessageAt) c.lastMessageAt = info.lastMessageAt;
    }
    return c;
  }

  // ---------- REST (Protocol A) --------------------------------------------------------------
  async function api(path, options) {
    const opts = Object.assign({ headers: {} }, options || {});
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers);
    if (session) opts.headers.Authorization = 'Bearer ' + session.token;
    const res = await fetch(path, opts);
    if (res.status === 401 && session && path.indexOf('/api/auth/') !== 0) { logout('Your session expired. Please log in again.'); throw new Error('unauthorized'); }
    let body = null;
    try { body = await res.json(); } catch (e) { /* no body */ }
    if (!res.ok) { const err = new Error((body && (body.detail || body.title)) || ('HTTP ' + res.status)); err.status = res.status; throw err; }
    return { status: res.status, body };
  }

  // ---------- login / register ---------------------------------------------------------------
  let registering = false;
  $('toggleRegister').onclick = () => {
    registering = !registering;
    $('emailRow').classList.toggle('hidden', !registering);
    $('loginBtn').textContent = registering ? 'Register' : 'Log in';
    $('toggleRegister').textContent = registering ? 'I have an account' : 'Create account';
    $('authError').textContent = '';
  };

  async function submitAuth() {
    const username = $('username').value.trim(), password = $('password').value;
    $('authError').textContent = '';
    try {
      if (registering) {
        await api('/api/auth/register', { method: 'POST', body: JSON.stringify({
          username, email: $('email').value.trim(), password, displayName: username }) });
      }
      const res = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
      session = { token: res.body.accessToken, userId: res.body.userId, username: res.body.username };
      store.set('msg.session', session);
      startApp();
    } catch (e) { $('authError').textContent = e.message; }
  }
  $('loginBtn').onclick = submitAuth;
  $('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitAuth(); });

  function logout(message) {
    if (stomp) { stomp.disconnect(); stomp = null; }
    store.del('msg.session');
    timers.forEach(clearInterval); timers = [];
    session = null; convs = new Map(); pending = []; activeId = null; live = false; subscribed.clear();
    $('app').classList.add('hidden');
    $('auth').classList.remove('hidden');
    $('authError').textContent = message || '';
  }
  $('logout').onclick = () => logout('');

  // ---------- app start ----------------------------------------------------------------------
  async function startApp() {
    $('auth').classList.add('hidden');
    $('app').classList.remove('hidden');
    $('me').textContent = session.username;
    setAvatar($('meAvatar'), session.username);
    seenConvs.clear(); unreadSeen.clear(); emptyListSeen = false; titleConv = undefined;   // presentation
    users.set(session.userId, session.username);
    loadCache();
    renderList();
    setStatus();

    stomp = new StompLite((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws', {
      onConnected: onSocketUp,
      onDisconnected: () => { live = false; subscribed.clear(); setStatus(); },
      onReconnecting: () => setStatus(),
      onError: (msg) => {
        live = false; setStatus();
        if (/token|authenticat/i.test(msg)) logout('Your session expired. Please log in again.');
      }
    });
    stomp.connect(session.token);

    await refreshConversations().catch(() => {});
    timers.push(setInterval(() => { if (session) refreshConversations().catch(() => {}); }, 8000));
    timers.push(setInterval(() => { if (session) flushPending(); }, 3000));
  }
  window.addEventListener('online', () => { if (session) { flushPending(); refreshConversations().catch(() => {}); } });

  async function onSocketUp() {
    live = true; setStatus();
    stomp.subscribe('/user/queue/acks', onAck);
    subscribed.clear();
    await refreshConversations().catch(() => {});
    flushPending();
  }

  async function refreshConversations() {
    const res = await api('/api/conversations');
    for (const info of res.body) {
      const known = convs.has(info.id);
      const c = ensureConv(info);
      resolveName(c);
      if (live && !subscribed.has(c.id)) { subscribe(c); }
      if (!known || live) syncConversation(c.id);
    }
    renderList();
  }

  function subscribe(c) {
    subscribed.add(c.id);
    stomp.subscribe('/topic/conversations.' + c.id, (body) => {
      let m; try { m = JSON.parse(body); } catch (e) { return; }
      applyMessage(m, true);
    });
  }

  // ---------- names --------------------------------------------------------------------------
  async function userName(id) {
    if (users.has(id)) return users.get(id);
    try { const r = await api('/api/users/' + id); users.set(id, r.body.displayName || r.body.username); }
    catch (e) { users.set(id, id.substring(0, 8)); }
    return users.get(id);
  }
  async function resolveName(c) {
    if (c.type === 'PRIVATE' && !c.name) {
      const other = (c.participantIds || []).find((p) => p !== session.userId);
      if (other) { c.name = await userName(other); renderList(); if (activeId === c.id) renderChat(); }
    }
  }

  // ---------- messages: apply, dedupe, sync ----------------------------------------------------
  function applyMessage(m, live) {
    const c = convs.get(m.conversationId);
    if (!c) { refreshConversations().catch(() => {}); return; }
    if (c.messages.has(m.serverSequence)) return;                        // duplicate: ignore
    c.messages.set(m.serverSequence, {
      messageId: m.messageId, clientMessageId: m.clientMessageId, conversationId: m.conversationId,
      senderId: m.senderId, content: m.content, serverSequence: m.serverSequence, createdAt: m.createdAt });
    pending = pending.filter((p) => p.clientMessageId !== m.clientMessageId);
    const before = c.lastSeq;
    while (c.messages.has(c.lastSeq + 1)) c.lastSeq++;
    if (m.serverSequence > before + 1 && c.lastSeq === before) syncConversation(c.id);   // a gap: ask the server
    if (live && m.senderId !== session.userId && activeId !== c.id) c.unread++;
    if (!c.lastMessageAt || m.createdAt > c.lastMessageAt) c.lastMessageAt = m.createdAt;
    userName(m.senderId).then(() => { if (activeId === c.id) renderMessages(); });
    saveCache();
    renderList();
    if (activeId === c.id) renderMessages();
  }

  async function syncConversation(id) {
    if (syncing.has(id)) return;
    syncing.add(id);
    try {
      const c = convs.get(id);
      let after = c.lastSeq, more = true;
      while (more) {
        const res = await api('/api/conversations/' + id + '/messages?after=' + after + '&limit=100');
        for (const m of res.body.messages) applyMessage(m, false);
        after = res.body.nextAfter; more = res.body.hasMore;
      }
    } catch (e) { /* offline: the next reconnect or poll tries again */ }
    finally { syncing.delete(id); }
  }

  // ---------- sending ------------------------------------------------------------------------
  function enqueue(conversationId, content) {
    pending.push({ clientMessageId: uuid(), conversationId, content, createdAt: new Date().toISOString(), error: null });
    saveCache(); renderMessages(); flushPending();
  }

  function onAck(body) {
    let ack; try { ack = JSON.parse(body); } catch (e) { return; }
    const p = pending.find((x) => x.clientMessageId === ack.clientMessageId);
    if (!p) return;
    p.inFlight = false;
    if (ack.status === 'ACCEPTED') {
      applyMessage({ messageId: ack.messageId, clientMessageId: p.clientMessageId, conversationId: p.conversationId,
        senderId: session.userId, content: p.content, serverSequence: ack.serverSequence, createdAt: ack.createdAt }, false);
    } else if (ack.status === 'REJECTED') {
      p.error = ack.error || 'rejected';
    } // UNAVAILABLE: stays queued and is retried with the same clientMessageId
    saveCache(); renderMessages(); setStatus();
  }

  async function flushPending() {
    if (flushing || !session || pending.length === 0) return;
    flushing = true;
    try {
      for (const p of pending.slice()) {
        if (p.error || p.inFlight && Date.now() - p.inFlight < 8000) continue;
        if (live && stomp && stomp.send('/app/chat.send',
            { clientMessageId: p.clientMessageId, conversationId: p.conversationId, content: p.content })) {
          p.inFlight = Date.now();                                        // wait for the ack (or retry after 8 s)
        } else {
          try {                                                           // socket down: use REST instead
            const res = await api('/api/messages', { method: 'POST', body: JSON.stringify(
              { clientMessageId: p.clientMessageId, conversationId: p.conversationId, content: p.content }) });
            applyMessage(res.body, false);
          } catch (e) {
            if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) p.error = e.message;
            break;                                                        // offline: keep the rest queued
          }
        }
      }
    } finally { flushing = false; saveCache(); renderMessages(); setStatus(); }
  }

  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('text').value.trim();
    if (!text || !activeId) return;
    $('text').value = '';
    enqueue(activeId, text);
  });

  // ---------- rendering ----------------------------------------------------------------------
  function setStatus() {
    const el = $('status'), queued = pending.filter((p) => !p.error).length;
    if (live) { el.textContent = queued ? 'live · ' + queued + ' sending' : 'live'; el.className = 'pill live'; }
    else if (navigator.onLine === false) { el.textContent = 'offline' + (queued ? ' · ' + queued + ' queued' : ''); el.className = 'pill off'; }
    else { el.textContent = 'reconnecting' + (queued ? ' · ' + queued + ' queued' : ''); el.className = 'pill wait'; }
  }
  window.addEventListener('offline', setStatus);

  function convTitle(c) { return c.name || (c.type === 'GROUP' ? 'Group' : 'Chat'); }

  function lastText(c) {
    let best = null;
    for (const m of c.messages.values()) if (!best || m.serverSequence > best.serverSequence) best = m;
    return best ? best.content : '';
  }

  function renderList() {
    const list = $('convList');
    list.textContent = '';
    const sorted = Array.from(convs.values()).sort((a, b) => String(b.lastMessageAt || b.createdAt || '').localeCompare(String(a.lastMessageAt || a.createdAt || '')));
    let freshRows = 0;                             // presentation: stagger for rows that are new to the screen
    for (const c of sorted) {
      const isNew = !seenConvs.has(c.id);
      const row = document.createElement('div');
      row.className = 'conv' + (c.id === activeId ? ' active' : '') + (isNew ? ' new' : '');
      if (isNew) { seenConvs.add(c.id); row.style.setProperty('--i', Math.min(freshRows++, 12)); }
      const name = document.createElement('div'); name.className = 'name';
      name.textContent = convTitle(c);
      const last = document.createElement('span'); last.className = 'last'; last.textContent = lastText(c);
      name.appendChild(last);
      row.appendChild(avatarEl(convTitle(c)));
      row.appendChild(name);
      if (c.unread) {
        const b = document.createElement('span'); b.className = 'badge'; b.textContent = c.unread;
        if (c.unread !== (unreadSeen.get(c.id) || 0)) b.classList.add('pop');   // presentation: pop only when the count changes
        row.appendChild(b);
      }
      unreadSeen.set(c.id, c.unread);
      row.onclick = () => openConversation(c.id);
      list.appendChild(row);
    }
    if (sorted.length === 0) {
      const d = document.createElement('div'); d.className = 'empty' + (emptyListSeen ? '' : ' new');
      d.style.padding = '20px'; d.textContent = 'No conversations yet.';
      emptyListSeen = true;
      list.appendChild(d);
    } else emptyListSeen = false;
  }

  function openConversation(id) {
    activeId = id;
    const c = convs.get(id); c.unread = 0;
    seenMsgs = new Set(); paintAll = true; hadEmptyMsg = false;   // presentation: repaint this conversation without animations
    $('app').classList.add('in-chat');
    $('composer').classList.remove('hidden');
    renderList(); renderChat();
    syncConversation(id);
  }
  $('back').onclick = () => { activeId = null; $('app').classList.remove('in-chat'); renderList(); };

  function renderChat() {
    const c = convs.get(activeId);
    const title = $('chatTitle');
    title.textContent = c ? convTitle(c) : 'Select a conversation';
    if (activeId !== titleConv) {                  // presentation: slide the title in when you switch conversation
      titleConv = activeId;
      title.classList.remove('swap'); void title.offsetWidth; title.classList.add('swap');
    }
    const av = $('chatAvatar');
    if (c) { av.style.display = ''; setAvatar(av, convTitle(c)); } else { av.style.display = 'none'; }
    renderMessages();
  }

  function renderMessages() {
    const box = $('messages');
    const c = convs.get(activeId);
    if (!c) return;
    const fresh = new Set();                       // presentation: keys after this paint
    // Only bubbles the user has not seen yet pop in: never on a conversation's first paint, and never while a
    // history sync is landing (otherwise opening an old chat would flash every message in at once).
    const animateNew = !paintAll && !syncing.has(activeId);
    box.textContent = '';
    const confirmed = Array.from(c.messages.values()).sort((a, b) => a.serverSequence - b.serverSequence);
    for (const m of confirmed) {
      const key = 's' + m.serverSequence;
      // a confirmed bubble that replaces its own pending bubble is already on screen: no second entrance
      const isNew = animateNew && !seenMsgs.has(key) && !seenMsgs.has('p' + m.clientMessageId);
      fresh.add(key);
      box.appendChild(bubble(m.senderId === session.userId, users.get(m.senderId) || '', m.content,
        fmtTime(m.createdAt) + (m.senderId === session.userId ? ' ✓' : ''), false, c.type === 'GROUP', isNew));
    }
    for (const p of pending.filter((x) => x.conversationId === c.id)) {
      const key = 'p' + p.clientMessageId;
      const isNew = animateNew && !seenMsgs.has(key);
      fresh.add(key);
      box.appendChild(bubble(true, '', p.content, p.error ? 'not sent: ' + p.error : (live ? 'sending' : 'waiting for connection'), true, false, isNew));
    }
    seenMsgs = fresh;
    paintAll = false;
    const empty = !box.firstChild;
    if (empty) {
      const d = document.createElement('div');
      d.className = 'empty' + (hadEmptyMsg ? '' : ' new');   // presentation: rise in once, not on every refresh
      d.textContent = 'No messages yet. Say hello!';
      box.appendChild(d);
    }
    hadEmptyMsg = empty;
    box.scrollTo({ top: box.scrollHeight, behavior: animateNew ? 'smooth' : 'auto' });
  }

  function bubble(mine, by, text, meta, isPending, showBy, isNew) {
    const el = document.createElement('div');
    el.className = 'msg' + (mine ? ' mine' : '') + (isPending ? ' pending' : '') + (isNew ? ' new' : '');
    let host = el;
    if (!mine && by) {                                    // presentation: avatar beside the other user's bubbles
      el.classList.add('row');
      el.appendChild(avatarEl(by, 'sm'));
      host = document.createElement('div');
      host.className = 'col';
      el.appendChild(host);
    }
    if (!mine && showBy && by) { const b = document.createElement('div'); b.className = 'by'; b.textContent = by; host.appendChild(b); }
    const t = document.createElement('div'); t.className = 'text'; t.textContent = text; host.appendChild(t);
    const m = document.createElement('div'); m.className = 'meta'; m.textContent = meta; host.appendChild(m);
    return el;
  }

  // ---------- new chat / new group dialogs -----------------------------------------------------
  document.querySelectorAll('[data-close]').forEach((b) => b.onclick = () => $(b.dataset.close).close());

  $('newChat').onclick = () => { $('searchBox').value = ''; $('hits').textContent = ''; $('chatDialog').showModal(); $('searchBox').focus(); };
  let searchTimer = null;
  $('searchBox').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const q = $('searchBox').value.trim();
      $('hits').textContent = '';
      if (q.length < 2) return;
      try {
        const res = await api('/api/users/search?q=' + encodeURIComponent(q));
        for (const u of res.body.filter((x) => x.id !== session.userId)) {
          users.set(u.id, u.displayName || u.username);
          const d = document.createElement('div'); d.className = 'hit'; d.textContent = u.displayName ? u.displayName + '  (@' + u.username + ')' : '@' + u.username;
          d.onclick = () => startPrivate(u.id);
          $('hits').appendChild(d);
        }
      } catch (e) { $('hits').textContent = e.message; }
    }, 250);
  });

  async function startPrivate(userId) {
    try {
      const res = await api('/api/conversations/private', { method: 'POST', body: JSON.stringify({ targetUserId: userId }) });
      $('chatDialog').close();
      const c = ensureConv(res.body.conversation || res.body);
      await resolveName(c);
      if (live && !subscribed.has(c.id)) subscribe(c);
      openConversation(c.id);
    } catch (e) { $('hits').textContent = e.message; }
  }

  $('newGroup').onclick = () => { $('groupName').value = ''; $('groupMembers').value = ''; $('groupError').textContent = ''; $('groupDialog').showModal(); };
  $('createGroup').onclick = async () => {
    try {
      const names = $('groupMembers').value.split(',').map((s) => s.trim()).filter(Boolean);
      const ids = [];
      for (const n of names) {
        const res = await api('/api/users/search?q=' + encodeURIComponent(n));
        const hit = res.body.find((u) => u.username.toLowerCase() === n.toLowerCase());
        if (!hit) throw new Error('No user named "' + n + '"');
        ids.push(hit.id);
      }
      const res = await api('/api/conversations/group', { method: 'POST', body: JSON.stringify({ name: $('groupName').value.trim(), memberIds: ids }) });
      $('groupDialog').close();
      const c = ensureConv(res.body);
      if (live && !subscribed.has(c.id)) subscribe(c);
      openConversation(c.id);
    } catch (e) { $('groupError').textContent = e.message; }
  };

  // ---------- boot ---------------------------------------------------------------------------
  if (session && session.token) startApp(); else $('auth').classList.remove('hidden');
})();
