(() => {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const LS_SERVER = 'linkup_server_url';
  const LS_ME = 'linkup_me';
  const LS_UNREAD = 'linkup_unread';
  const LS_LAST = 'linkup_last_msg';
  const LS_HISTORY = 'linkup_history'; // نسخة محلية من الرسايل محفوظة على الجهاز نفسه

  let serverUrl = localStorage.getItem(LS_SERVER) || ''; // '' = نفس العنوان اللي فاتح منه الصفحة
  let me = JSON.parse(localStorage.getItem(LS_ME) || 'null');
  let members = [];
  let socket = null;
  let currentRoom = null; // 'all' أو id العضو اللي بتكلمه
  let unread = JSON.parse(localStorage.getItem(LS_UNREAD) || '{}');
  let lastMsg = JSON.parse(localStorage.getItem(LS_LAST) || '{}');
  let historyStore = JSON.parse(localStorage.getItem(LS_HISTORY) || '{}');

  // ---------------- Local message cache (محفوظ على الجهاز) ----------------
  function saveHistoryStore() { localStorage.setItem(LS_HISTORY, JSON.stringify(historyStore)); }
  function getCachedMessages(room) { return historyStore[room] || []; }
  function cacheMessages(room, msgs) {
    if (!msgs || !msgs.length) return;
    const existing = historyStore[room] || [];
    const byId = new Map(existing.map((m) => [m.id, m]));
    msgs.forEach((m) => byId.set(m.id, m));
    const merged = Array.from(byId.values()).sort((a, b) => a.ts - b.ts);
    historyStore[room] = merged.slice(-300); // آخر 300 رسالة لكل محادثة كفاية
    saveHistoryStore();
  }
  function cacheMessage(msg) { cacheMessages(msg.room, [msg]); }

  function apiBase() {
    return serverUrl ? (serverUrl.startsWith('http') ? serverUrl : 'http://' + serverUrl) : '';
  }

  function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toast._h);
    toast._h = setTimeout(() => t.classList.remove('show'), 2400);
  }

  function showScreen(id) {
    $$('.screen').forEach((s) => s.classList.remove('active'));
    $('#' + id).classList.add('active');
    // في شاشة الشات، النافبار بيبقى دوك مستخبي على اليمين عشان مايغطيش على input bar، وبيطلع بسهم
    const inChat = id === 'screen-chat';
    const nav = $('#bottomNav');
    const peek = $('#btnNavPeek');
    if (nav) { nav.classList.toggle('side-dock', inChat); nav.classList.remove('open'); }
    if (peek) peek.classList.toggle('show', inChat);
  }

  function avatarColor(id) {
    const colors = ['#8b2fd6', '#d6358b', '#3f7fd6', '#2fb3a8', '#d68a2f', '#6b2fd6', '#d62f4e'];
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return colors[h % colors.length];
  }
  function initials(name) {
    return (name || '?').trim().slice(0, 1);
  }

  function saveUnread() { localStorage.setItem(LS_UNREAD, JSON.stringify(unread)); }
  function saveLast() { localStorage.setItem(LS_LAST, JSON.stringify(lastMsg)); }

  function roomIdFor(memberId) {
    if (!me) return null;
    return 'dm:' + [me.id, memberId].sort().join('|');
  }

  // ---------------- Connection ----------------
  function connectSocket() {
    if (socket) { socket.disconnect(); socket = null; }
    const url = apiBase() || undefined; // undefined = نفس الأصل
    socket = io(url, { transports: ['websocket', 'polling'] });

    socket.on('connect', () => {
      renderConnStatus(true);
      if (me && me.phone) doLogin(me.phone, me.pin, true);
    });
    socket.on('connect_error', () => renderConnStatus(false));
    socket.on('disconnect', () => renderConnStatus(false));

    socket.on('presence', () => { /* ممكن نستخدمها بعدين لعرض أونلاين */ });

    socket.on('new_message', (msg) => {
      cacheMessage(msg);
      lastMsg[msg.room] = msg;
      saveLast();
      if (msg.room === currentRoom && $('#screen-chat').classList.contains('active')) {
        if (!shownMsgIds.has(msg.id)) { // عشان الرسالة اللي إحنا بعتناها ماتتكررش (رد السيرفر + صدى new_message)
          appendBubble(msg);
          scrollChatBottom();
        }
      } else if (msg.from !== (me && me.id)) {
        unread[msg.room] = (unread[msg.room] || 0) + 1;
        saveUnread();
      }
      renderHome();
    });
  }

  function renderConnStatus(ok) {
    const box = $('#connStatus');
    if (!box) return;
    const label = serverUrl ? `لوكال: ${serverUrl}` : 'أونلاين (Render)';
    box.innerHTML = `<span class="status-pill"><span class="dot ${ok ? '' : 'off'}"></span>${ok ? 'متصل' : 'مش متصل'} — ${label}</span>`;
    const hint = $('#connHint');
    if (hint) hint.textContent = ok ? '' : 'بتحاول تتصل... لو فشل جرّب اتصال اللوكال من زرار الموجة.';
  }

  // ---------------- Contacts / Login ----------------
  async function fetchContacts() {
    const res = await fetch(apiBase() + '/api/contacts');
    const data = await res.json();
    members = data.members || [];
  }

  // الدخول بقى بالرقم: تكتب رقمك، لو الرقم ده ليه PIN هيطلبه، غير كده هتدخل على طول.
  let pendingPhone = null;

  function doLogin(phone, pin, silent) {
    if (!phone) return;
    socket.emit('login', { phone, pin }, (res) => {
      if (!res || !res.ok) {
        if (res && res.needsPin) {
          pendingPhone = phone;
          $('#pinArea').style.display = 'block';
          $('#loginError').textContent = res.error || '';
          const box = $('#pinBox');
          box.querySelectorAll('input').forEach((i) => (i.value = ''));
          box.querySelector('input').focus();
          return;
        }
        if (silent) {
          // الجلسة المحفوظة بقت مش صالحة (اتغير الرقم أو اتشال من الليستة)
          me = null;
          localStorage.removeItem(LS_ME);
          showScreen('screen-login');
          return;
        }
        $('#loginError').textContent = (res && res.error) || 'فشل الدخول';
        return;
      }
      me = { id: res.member.id, name: res.member.name, phone, pin: pin || null };
      localStorage.setItem(LS_ME, JSON.stringify(me));
      $('#myAvatar').textContent = initials(me.name);
      $('#myAvatar').style.background = avatarColor(me.id);
      $('#pinArea').style.display = 'none';
      $('#loginError').textContent = '';
      showScreen('screen-home');
      renderHome();
      setupPushNotifications();
    });
  }

  // ---------------- Push notifications ----------------
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
  }

  async function setupPushNotifications() {
    // الإشعارات محتاجة https (شغالة أونلاين على Render، مش هتشتغل في وضع اللوكال بالـ IP العادي)
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
    if (Notification.permission === 'denied') return;
    try {
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (permission !== 'granted') return;
        const res = await fetch(apiBase() + '/api/vapid-public-key');
        const { publicKey } = await res.json();
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
      }
      socket.emit('save_push_subscription', sub.toJSON());
    } catch (e) {
      // مش متاحة دلوقتي (زي وضع اللوكال من غير https) — التطبيق يفضل شغال عادي من غيرها
    }
  }

  // ---------------- Home / conversation list ----------------
  function renderHome() {
    const list = $('#convList');
    if (!me) return;
    list.innerHTML = '';

    const rows = [];
    // جروب الشلة
    rows.push({ id: 'all', room: 'all', name: '👥 الشلة', isGroup: true });
    members.filter((m) => m.id !== me.id).forEach((m) => {
      rows.push({ id: m.id, room: roomIdFor(m.id), name: m.name, isGroup: false });
    });

    rows.forEach((r) => {
      const last = lastMsg[r.room];
      const count = unread[r.room] || 0;
      const row = document.createElement('div');
      row.className = 'conv-row';
      row.innerHTML = `
        <span class="avatar" style="background:${avatarColor(r.id)}">${r.isGroup ? '👥' : initials(r.name)}</span>
        <div class="conv-main">
          <div class="conv-name">${r.name}</div>
          <div class="conv-msg">${last ? escapeHtml(last.text) : 'من غير رسايل لسه'}</div>
        </div>
        <div class="conv-side">
          <div class="conv-time">${last ? timeLabel(last.ts) : ''}</div>
          ${count ? `<span class="badge">${count}</span>` : ''}
        </div>`;
      row.onclick = () => openChat(r);
      list.appendChild(row);
    });
  }

  function timeLabel(ts) {
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------------- Chat ----------------
  let currentTarget = null; // { id, name, isGroup }
  let shownMsgIds = new Set(); // عشان نمنع ظهور نفس الرسالة مرتين (رد السيرفر + صدى new_message)
  function openChat(r) {
    currentTarget = r;
    currentRoom = r.room;
    unread[r.room] = 0;
    saveUnread();
    $('#chatTitle').textContent = r.name;
    $('#chatSub').textContent = r.isGroup ? 'كل الشلة' : '';
    $('#chatAvatar').textContent = r.isGroup ? '👥' : initials(r.name);
    $('#chatAvatar').style.background = avatarColor(r.id);
    showScreen('screen-chat');

    // نعرض الكاش المحفوظ على الجهاز على طول (شغال حتى لو أوفلاين)
    renderChatMessages(getCachedMessages(r.room));
    scrollChatBottom();

    if (socket && socket.connected) {
      socket.emit('get_history', { room: r.room }, (res) => {
        if (res && res.ok) {
          cacheMessages(r.room, res.messages);
          renderChatMessages(getCachedMessages(r.room));
          scrollChatBottom();
          const msgs = getCachedMessages(r.room);
          if (msgs.length) {
            lastMsg[r.room] = msgs[msgs.length - 1];
            saveLast();
          }
        }
      });
    } else {
      toast('أوفلاين — ده آخر رسايل متسجلة عندك على الجهاز');
    }
    renderHome();
  }

  function renderChatMessages(msgs) {
    $('#chatMessages').innerHTML = '';
    shownMsgIds = new Set();
    msgs.forEach(appendBubble);
  }

  function appendBubble(msg) {
    const mine = me && msg.from === me.id;
    const sender = members.find((m) => m.id === msg.from);
    const box = $('#chatMessages');
    const row = document.createElement('div');
    row.className = 'bubble-row' + (mine ? ' me' : '') + (msg.pending ? ' pending' : '');
    const senderLabel = !mine && currentTarget && currentTarget.isGroup && sender ? `<div class="bubble-sender">${sender.name}</div>` : '';
    row.innerHTML = `<div>${senderLabel}<div class="bubble">${escapeHtml(msg.text)}</div><div class="bubble-meta">${timeLabel(msg.ts)}</div></div>`;
    box.appendChild(row);
    if (msg.id) shownMsgIds.add(msg.id);
    return row;
  }

  function scrollChatBottom() {
    const box = $('#chatMessages');
    box.scrollTop = box.scrollHeight + 200;
  }

  function sendCurrentMessage() {
    const input = $('#msgInput');
    const text = input.value.trim();
    if (!text || !currentTarget) return;
    input.value = '';

    // إرسال متفائل: نعرض الرسالة فورًا من غير ما ننتظر رد السيرفر، عشان الإرسال مايحسّش إنه بطيء
    const tempId = 'temp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const tempRow = appendBubble({ id: tempId, room: currentTarget.room, from: me.id, text, ts: Date.now(), pending: true });
    scrollChatBottom();

    socket.emit('send_message', { room: currentTarget.room, text, to: currentTarget.isGroup ? null : currentTarget.id }, (res) => {
      if (tempRow && tempRow.parentNode) tempRow.remove();
      if (res && res.ok) {
        if (!shownMsgIds.has(res.message.id)) { // ممكن تكون ظهرت بالفعل عن طريق new_message لو رجعت قبل رد السيرفر
          cacheMessage(res.message);
          appendBubble(res.message);
          scrollChatBottom();
        }
        lastMsg[res.message.room] = res.message;
        saveLast();
        renderHome();
      } else {
        toast((res && res.error) || 'فشل الإرسال');
      }
    });
  }

  // ---------------- Nearby / local server sheet ----------------
  function openSheet(id) { $('#' + id).classList.add('active'); }
  function closeSheet(id) { $('#' + id).classList.remove('active'); }

  function setupNearbySheet() {
    $('#localUrlInput').value = serverUrl;
    renderConnStatus(!!socket && socket.connected);
    $('#btnNearby').onclick = () => { openSheet('nearbySheet'); renderConnStatus(!!socket && socket.connected); };
    $('#closeNearby').onclick = () => closeSheet('nearbySheet');
    $('#btnConnectLocal').onclick = async () => {
      const val = $('#localUrlInput').value.trim();
      if (!val) return toast('اكتب عنوان السيرفر اللوكال');
      serverUrl = val;
      localStorage.setItem(LS_SERVER, serverUrl);
      await reboot();
      closeSheet('nearbySheet');
    };
    $('#btnConnectOnline').onclick = async () => {
      serverUrl = '';
      localStorage.removeItem(LS_SERVER);
      await reboot();
      closeSheet('nearbySheet');
    };
    $('#btnNearby').classList.toggle('local-active', !!serverUrl);
  }

  function setupProfileSheet() {
    $('#myAvatar').onclick = () => {
      if (!me) return;
      $('#profileName').textContent = me.name;
      $('#currentPinInput').value = '';
      $('#newPinInput').value = '';
      $('#profileError').textContent = '';
      openSheet('profileSheet');
    };
    $('#closeProfile').onclick = () => closeSheet('profileSheet');
    $('#savePinBtn').onclick = () => {
      const currentPin = $('#currentPinInput').value.trim();
      const newPin = $('#newPinInput').value.trim();
      if (newPin && !/^\d{4}$/.test(newPin)) {
        $('#profileError').textContent = 'الباسورد الجديد لازم يكون 4 أرقام بالظبط';
        return;
      }
      socket.emit('set_pin', { currentPin, newPin }, (res) => {
        if (!res || !res.ok) {
          $('#profileError').textContent = (res && res.error) || 'فشل الحفظ';
          return;
        }
        me.pin = res.pin;
        localStorage.setItem(LS_ME, JSON.stringify(me));
        closeSheet('profileSheet');
        toast(res.pin ? 'اتحفظ الباسورد الجديد' : 'اتلغى الباسورد');
      });
    };
  }

  function setupContactsSheet() {
    const render = () => {
      const box = $('#contactsBody');
      box.innerHTML = '';
      members.filter((m) => !me || m.id !== me.id).forEach((m) => {
        const b = document.createElement('button');
        b.className = 'member-btn';
        b.innerHTML = `<span class="avatar sm" style="background:${avatarColor(m.id)}">${initials(m.name)}</span><span>${m.name}</span>`;
        b.onclick = () => { closeSheet('contactsSheet'); openChat({ id: m.id, room: roomIdFor(m.id), name: m.name, isGroup: false }); };
        box.appendChild(b);
      });
    };
    $('#closeContacts').onclick = () => closeSheet('contactsSheet');
    return render;
  }

  async function reboot() {
    connectSocket();
    try { await fetchContacts(); } catch (e) { toast('مش قادر يوصل للسيرفر ده'); }
    renderContactsSheetFn && renderContactsSheetFn();
    renderHome();
    $('#btnNearby').classList.toggle('local-active', !!serverUrl);
  }

  let renderContactsSheetFn = null;

  function wireNav() {
    $$('.nav-btn').forEach((btn) => {
      btn.onclick = () => {
        $$('.nav-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const which = btn.dataset.nav;
        if (which === 'home') { showScreen('screen-home'); renderHome(); }
        else if (which === 'group') { openChat({ id: 'all', room: 'all', name: '👥 الشلة', isGroup: true }); }
        else if (which === 'contacts' || which === 'newmsg') { renderContactsSheetFn && renderContactsSheetFn(); openSheet('contactsSheet'); }
        $('#bottomNav').classList.remove('open'); // قفل الدوك بعد ما تستخدمه
      };
    });
    $('#btnNavPeek').onclick = () => $('#bottomNav').classList.toggle('open');
    $('#btnBack').onclick = () => { showScreen('screen-home'); $$('.nav-btn').forEach((b) => b.classList.remove('active')); $('[data-nav="home"]').classList.add('active'); renderHome(); };
    $('#btnSend').onclick = sendCurrentMessage;
    $('#msgInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendCurrentMessage(); });
    $('#btnClearChat').onclick = () => {
      unread = {}; saveUnread(); renderHome(); toast('اتعلمت كل الرسايل إنها متقرية');
    };
  }

  function wirePinBox() {
    const inputs = $$('#pinBox input');
    inputs.forEach((inp, idx) => {
      inp.addEventListener('input', () => {
        if (inp.value && idx < inputs.length - 1) inputs[idx + 1].focus();
      });
    });
    $('#pinSubmit').onclick = () => {
      const pin = inputs.map((i) => i.value).join('');
      if (!pendingPhone) return;
      doLogin(pendingPhone, pin || null, false);
    };
  }

  function wirePhoneLogin() {
    const submit = () => {
      const phone = $('#phoneInput').value.trim();
      if (!phone) { $('#loginError').textContent = 'اكتب رقمك الأول'; return; }
      doLogin(phone, null, false);
    };
    $('#phoneSubmit').onclick = submit;
    $('#phoneInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  }

  async function init() {
    if (me) {
      $('#myAvatar').textContent = initials(me.name);
      $('#myAvatar').style.background = avatarColor(me.id);
    }
    wireNav();
    wirePinBox();
    wirePhoneLogin();
    setupNearbySheet();
    setupProfileSheet();
    renderContactsSheetFn = setupContactsSheet();

    connectSocket();
    try {
      await fetchContacts();
    } catch (e) {
      toast('مش قادر يوصل بالسيرفر — جرب اتصال اللوكال');
    }
    renderContactsSheetFn();

    if (me) {
      showScreen('screen-home');
      renderHome();
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  init();
})();
