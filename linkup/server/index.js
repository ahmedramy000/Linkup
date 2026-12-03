// Linkup server — شات الشلة
// بيشتغل أونلاين (Render) أو لوكال (جهاز حد منكم شغال على نفس الواي فاي) بنفس الكود.

const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const webpush = require('web-push');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const CONTACTS_FILE = path.join(__dirname, 'contacts.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
const SUBS_FILE = path.join(DATA_DIR, 'push-subs.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(MESSAGES_FILE)) fs.writeFileSync(MESSAGES_FILE, JSON.stringify({}), 'utf8');

// مفاتيح الإشعارات (VAPID) بتتعمل مرة واحدة بس وتتحفظ، عشان لو اتولدت من جديد كل اشتراكات الناس تبوظ
function loadOrCreateVapidKeys() {
  if (fs.existsSync(VAPID_FILE)) return JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
  const keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(keys, null, 2), 'utf8');
  return keys;
}
const vapidKeys = loadOrCreateVapidKeys();
webpush.setVapidDetails('mailto:linkup@example.com', vapidKeys.publicKey, vapidKeys.privateKey);

function loadSubs() {
  try { return JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')); } catch { return {}; }
}
function saveSubs(all) { fs.writeFileSync(SUBS_FILE, JSON.stringify(all, null, 2), 'utf8'); }

// بيبعت إشعار Push لأعضاء معينين، وبيشيل أي اشتراك بقى منتهي (404/410)
async function sendPushToMembers(memberIds, payload) {
  const all = loadSubs();
  let changed = false;
  const body = JSON.stringify(payload);
  for (const id of memberIds) {
    const subs = all[id] || [];
    for (let i = subs.length - 1; i >= 0; i--) {
      try {
        await webpush.sendNotification(subs[i], body);
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          subs.splice(i, 1);
          changed = true;
        }
      }
    }
  }
  if (changed) saveSubs(all);
}

function loadContactsRaw() {
  return JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8'));
}

function saveContactsRaw(raw) {
  fs.writeFileSync(CONTACTS_FILE, JSON.stringify(raw, null, 2), 'utf8');
}

function loadContacts() {
  return loadContactsRaw().members || [];
}

function loadMessages() {
  try {
    return JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveMessages(all) {
  fs.writeFileSync(MESSAGES_FILE, JSON.stringify(all, null, 2), 'utf8');
}

// room id لمحادثة: "all" للجروب العام، أو ids الاتنين متحطين جنب بعض ترتيب أبجدي لل DM
function dmRoomId(a, b) {
  return 'dm:' + [a, b].sort().join('|');
}

// بيوحّد شكل الرقم عشان "01023653422" و"+201023653422" و"1023653422" يتحسبوا نفس الرقم
function normalizePhone(p) {
  if (!p) return '';
  let digits = String(p).replace(/\D/g, '');
  if (digits.startsWith('20') && digits.length === 12) digits = digits.slice(2);
  else if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);
  return digits; // المفروض يبقى 10 أرقام (زي 1023653422)
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'client')));

// يرجع أسماء الأعضاء بس (من غير أرقامهم) عشان تتعرض في ليستة الرسايل/جهات الاتصال.
// الدخول نفسه بقى بالرقم مش بالاختيار من الليستة.
app.get('/api/contacts', (req, res) => {
  const members = loadContacts().map(({ id, name }) => ({ id, name }));
  res.json({ members, groupRoom: 'all' });
});

app.get('/api/vapid-public-key', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});


const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const onlineUsers = new Map(); // memberId -> Set(socketId)

io.on('connection', (socket) => {
  let currentMemberId = null;

  socket.on('login', (payload, cb) => {
    const { phone, pin } = payload || {};
    const members = loadContacts();
    const target = normalizePhone(phone);
    const member = target ? members.find((m) => normalizePhone(m.phone) === target) : null;
    if (!member) return cb && cb({ ok: false, error: 'الرقم ده مش مسجل في الشلة' });
    if (member.pin && String(member.pin) !== String(pin || '')) {
      return cb && cb({ ok: false, needsPin: true, error: pin ? 'الباسورد غلط' : 'ادخل الباسورد الخاص بيك' });
    }
    currentMemberId = member.id;
    socket.data.memberId = member.id;
    socket.join('all');
    socket.join('user:' + member.id);

    if (!onlineUsers.has(member.id)) onlineUsers.set(member.id, new Set());
    onlineUsers.get(member.id).add(socket.id);

    io.to('all').emit('presence', { online: Array.from(onlineUsers.keys()) });

    cb && cb({ ok: true, member: { id: member.id, name: member.name, phone: member.phone } });
  });

  // كل عضو يقدر يحط/يغيّر الباسورد بتاعه بنفسه من داخل البروفايل
  socket.on('set_pin', (payload, cb) => {
    if (!currentMemberId) return cb && cb({ ok: false, error: 'سجل دخول الأول' });
    const { currentPin, newPin } = payload || {};
    const raw = loadContactsRaw();
    const member = (raw.members || []).find((m) => m.id === currentMemberId);
    if (!member) return cb && cb({ ok: false, error: 'مش لاقيك في الليستة' });

    if (member.pin && String(member.pin) !== String(currentPin || '')) {
      return cb && cb({ ok: false, error: 'الباسورد الحالي غلط' });
    }

    const cleanNew = (newPin || '').toString().trim();
    if (cleanNew === '') {
      member.pin = null; // إلغاء الباسورد
    } else {
      if (!/^\d{4}$/.test(cleanNew)) return cb && cb({ ok: false, error: 'الباسورد الجديد لازم يكون 4 أرقام' });
      member.pin = cleanNew;
    }
    saveContactsRaw(raw);
    cb && cb({ ok: true, pin: member.pin });
  });

  socket.on('save_push_subscription', (sub, cb) => {
    if (!currentMemberId || !sub || !sub.endpoint) return cb && cb({ ok: false });
    const all = loadSubs();
    if (!all[currentMemberId]) all[currentMemberId] = [];
    const exists = all[currentMemberId].some((s) => s.endpoint === sub.endpoint);
    if (!exists) all[currentMemberId].push(sub);
    saveSubs(all);
    cb && cb({ ok: true });
  });

  socket.on('get_history', ({ room }, cb) => {
    const all = loadMessages();
    cb && cb({ ok: true, messages: all[room] || [] });
  });

  socket.on('send_message', (payload, cb) => {
    if (!currentMemberId) return cb && cb({ ok: false, error: 'سجل دخول الأول' });
    const { room, text, to } = payload || {};

    if (!text || !String(text).trim()) return cb && cb({ ok: false, error: 'اكتب رسالة' });

    const targetRoom = room === 'all' ? 'all' : dmRoomId(currentMemberId, to);

    const msg = {
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      room: targetRoom,
      from: currentMemberId,
      type: 'text',
      text: String(text).trim().slice(0, 2000),
      ts: Date.now(),
    };

    const all = loadMessages();
    if (!all[targetRoom]) all[targetRoom] = [];
    all[targetRoom].push(msg);
    if (all[targetRoom].length > 500) all[targetRoom] = all[targetRoom].slice(-500); // عشان ملف الرسايل مايكبرش بلا حدود ويبطّئ كل إرسال
    saveMessages(all);

    if (targetRoom === 'all') {
      io.to('all').emit('new_message', msg);
    } else {
      io.to('user:' + currentMemberId).emit('new_message', msg);
      io.to('user:' + to).emit('new_message', msg);
    }
    cb && cb({ ok: true, message: msg });

    // إشعار Push للمستقبلين (مش للي بعت الرسالة)
    const senderMember = loadContacts().find((m) => m.id === currentMemberId);
    const senderName = senderMember ? senderMember.name : 'عضو';
    const recipients = targetRoom === 'all'
      ? loadContacts().map((m) => m.id).filter((id) => id !== currentMemberId)
      : [to];
    sendPushToMembers(recipients, {
      title: targetRoom === 'all' ? ('👥 الشلة — ' + senderName) : senderName,
      body: msg.text.slice(0, 120),
      data: { room: targetRoom },
    }).catch(() => {});
  });

  socket.on('disconnect', () => {
    if (currentMemberId && onlineUsers.has(currentMemberId)) {
      onlineUsers.get(currentMemberId).delete(socket.id);
      if (onlineUsers.get(currentMemberId).size === 0) onlineUsers.delete(currentMemberId);
      io.to('all').emit('presence', { online: Array.from(onlineUsers.keys()) });
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Linkup server running on port ${PORT}`);
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  if (ips.length) {
    console.log('لو هتشغلوه لوكال على نفس الواي فاي، ادخلوا من أي جهاز تاني على:');
    ips.forEach((ip) => console.log(`  http://${ip}:${PORT}`));
  }
});
