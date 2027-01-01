const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');

function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const ADMIN_USERNAME = String(process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_PASSWORD_HASH_ENV = String(process.env.ADMIN_PASSWORD_HASH || '').trim();
const ADMIN_PASSWORD_GENERATED = !process.env.ADMIN_PASSWORD && !ADMIN_PASSWORD_HASH_ENV;
const ADMIN_PASSWORD_RAW = ADMIN_PASSWORD_GENERATED
  ? crypto.randomBytes(9).toString('base64url')
  : (process.env.ADMIN_PASSWORD || '');
const ADMIN_COOKIE_NAME = 'kchat_admin_session';
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const ADMIN_LOGIN_MAX_ATTEMPTS = 8;
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

const MAX_ROOMS = 100;
const MAX_MESSAGES_PER_ROOM = 500;
const MAX_ARCHIVED_ROOMS = 200;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'room-history.json');
const LOCK_FILE = path.join(DATA_DIR, 'site-lock.json');
const MAX_ROOM_CAPACITY = 50;
const MIN_ROOM_CAPACITY = 2;
const DEFAULT_ROOM_CAPACITY = 16;
const EMPTY_ROOM_GRACE_MS = 15000;

const ALLOWED_CATEGORIES = ['General', 'Hangout', 'Gaming', 'Study', 'Tech', 'Music'];
const ALLOWED_COLORS = [
  '#0F9D78',
  '#2563EB',
  '#D97706',
  '#DC2626',
  '#7C3AED',
  '#DB2777',
  '#0891B2',
  '#4F46E5',
  '#65A30D',
  '#EA580C',
];
const ALLOWED_REACTIONS = new Set(['👍', '❤️', '😂', '🔥', '🎉', '😮']);

const RANDOM_ADJECTIVES = [
  'Amber', 'Brisk', 'Calm', 'Clever', 'Cosmic', 'Crisp', 'Mellow',
  'Nimble', 'Sunny', 'Swift', 'Velvet', 'Quiet', 'Lucky', 'Bright',
  'Cedar', 'Silver', 'Harbor', 'Coral',
];
const RANDOM_NOUNS = [
  'Otter', 'Falcon', 'Fox', 'Finch', 'Panda', 'Lynx', 'Robin',
  'Koala', 'Badger', 'Heron', 'Otter', 'Comet', 'Breeze', 'Sparrow',
  'Maple', 'Cloud', 'Puffin', 'Wren',
];

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: false },
  maxHttpBufferSize: 1e5,
  pingInterval: 20000,
  pingTimeout: 20000,
});

// Basic hardening headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// In-memory state
const rooms = new Map(); // roomId -> Room
const users = new Map(); // socketId -> UserSession
const rateLimits = new Map(); // socketId -> { msgTimestamps, roomTimestamps, reactTimestamps }
const adminSessions = new Map(); // tokenHash -> { username, createdAt, expiresAt }
const adminLoginAttempts = new Map(); // ip -> number[]
let archivedRooms = []; // newest first

const siteLock = {
  locked: false,
  reason: '',
  lockedAt: null,
  lockedBy: null,
};

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function cleanSingleLine(value, maxLen) {
  return cleanText(value, maxLen).replace(/\s+/g, ' ');
}

function generateGuestName() {
  const adj = RANDOM_ADJECTIVES[crypto.randomInt(RANDOM_ADJECTIVES.length)];
  const noun = RANDOM_NOUNS[crypto.randomInt(RANDOM_NOUNS.length)];
  return `${adj} ${noun}`;
}

function randomColor() {
  return ALLOWED_COLORS[crypto.randomInt(ALLOWED_COLORS.length)];
}

function generateRoomId() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let id = '';
  for (let i = 0; i < 6; i++) {
    id += alphabet[crypto.randomInt(alphabet.length)];
  }
  return id;
}

function hashPasscode(passcode) {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync(passcode, salt, 32).toString('hex');
  return `${salt}:${digest}`;
}

function verifyPasscode(passcode, storedHash) {
  if (!storedHash) return true;
  if (typeof passcode !== 'string' || !passcode) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(passcode, salt, 32);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

const ADMIN_PASSWORD_HASH =
  ADMIN_PASSWORD_HASH_ENV && !process.env.ADMIN_PASSWORD
    ? ADMIN_PASSWORD_HASH_ENV
    : hashPasscode(ADMIN_PASSWORD_RAW);

function safeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function isSecureRequest(req) {
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

function setAdminSessionCookie(req, res, token) {
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAdminSessionCookie(req, res) {
  const parts = [
    `${ADMIN_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    'Max-Age=0',
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getAdminSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[ADMIN_COOKIE_NAME];
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const session = adminSessions.get(tokenHash);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    adminSessions.delete(tokenHash);
    return null;
  }
  return { tokenHash, ...session };
}

function checkSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients / same-origin requests without Origin header
  try {
    const parsed = new URL(origin);
    return parsed.host === req.headers.host;
  } catch {
    return false;
  }
}

function requireAdmin(req, res, next) {
  const session = getAdminSession(req);
  if (!session) {
    return res.status(401).json({ ok: false, error: 'Admin authentication required.' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !checkSameOrigin(req)) {
    return res.status(403).json({ ok: false, error: 'Cross-origin request denied.' });
  }
  req.adminSession = session;
  next();
}

function checkAdminLoginLimit(ip) {
  const now = Date.now();
  const attempts = (adminLoginAttempts.get(ip) || []).filter((t) => now - t < ADMIN_LOGIN_WINDOW_MS);
  adminLoginAttempts.set(ip, attempts);
  return attempts.length < ADMIN_LOGIN_MAX_ATTEMPTS;
}

function recordAdminLoginFailure(ip) {
  const now = Date.now();
  const attempts = (adminLoginAttempts.get(ip) || []).filter((t) => now - t < ADMIN_LOGIN_WINDOW_MS);
  attempts.push(now);
  adminLoginAttempts.set(ip, attempts);
}

function serializePublicSiteLock() {
  return {
    locked: siteLock.locked,
    reason: siteLock.reason,
    lockedAt: siteLock.lockedAt,
  };
}

function serializeAdminSiteLock() {
  return {
    locked: siteLock.locked,
    reason: siteLock.reason,
    lockedAt: siteLock.lockedAt,
    lockedBy: siteLock.lockedBy,
  };
}

function applySiteLock(nextLocked, rawReason, adminUsername) {
  const wasLocked = siteLock.locked;
  const cleanReason = cleanSingleLine(rawReason, 160);
  siteLock.locked = Boolean(nextLocked);

  if (siteLock.locked) {
    siteLock.reason = cleanReason;
    if (!wasLocked) {
      siteLock.lockedAt = Date.now();
      siteLock.lockedBy = adminUsername;
    }
    // Enforce lock across all active rooms immediately
    for (const room of rooms.values()) {
      if (room.typingSocketIds.size > 0) {
        room.typingSocketIds.clear();
        io.to(`room:${room.id}`).emit('room:typing', { typingUsers: [] });
      }
      for (const member of room.members.values()) {
        if (member.inVoice) {
          member.inVoice = false;
          member.muted = false;
          io.to(`room:${room.id}`).emit('voice:user-left', { socketId: member.socketId });
        }
      }
      if (!wasLocked) {
        const notice = siteLock.reason
          ? `Chat locked by administrator: ${siteLock.reason}`
          : 'Chat has been locked by an administrator.';
        addSystemMessage(room, notice);
      }
    }
  } else {
    siteLock.reason = '';
    siteLock.lockedAt = null;
    siteLock.lockedBy = null;
    if (wasLocked) {
      for (const room of rooms.values()) {
        addSystemMessage(room, 'Chat has been unlocked by an administrator.');
      }
    }
  }

  saveSiteLock();
  io.emit('site:lock-changed', serializePublicSiteLock());
  broadcastLobby();
}

function forceCloseRoomById(roomId, reasonText, archiveReason) {
  const room = rooms.get(roomId);
  if (!room) return false;
  clearRoomDeleteTimer(room);
  archiveRoom(room, archiveReason || reasonText || 'Room closed');

  io.to(`room:${roomId}`).emit('room:closed', {
    roomId,
    reason: reasonText,
  });

  for (const memberSocketId of Array.from(room.members.keys())) {
    const memberSession = users.get(memberSocketId);
    if (memberSession) memberSession.roomId = null;
    const memberSocket = io.sockets.sockets.get(memberSocketId);
    if (memberSocket) memberSocket.leave(`room:${roomId}`);
  }

  rooms.delete(roomId);
  broadcastLobby();
  return true;
}

function getLockedErrorMessage() {
  return siteLock.reason
    ? `Chat is locked by an administrator: ${siteLock.reason}`
    : 'Chat is currently locked by an administrator.';
}

// Cleanup expired admin sessions every 15 minutes
setInterval(() => {
  const now = Date.now();
  for (const [hash, sess] of adminSessions.entries()) {
    if (now > sess.expiresAt) adminSessions.delete(hash);
  }
  for (const [ip, timestamps] of adminLoginAttempts.entries()) {
    const recent = timestamps.filter((t) => now - t < ADMIN_LOGIN_WINDOW_MS);
    if (recent.length === 0) adminLoginAttempts.delete(ip);
    else adminLoginAttempts.set(ip, recent);
  }
}, 15 * 60 * 1000).unref();

function checkRateLimit(socketId, bucket, maxCount, windowMs) {
  let state = rateLimits.get(socketId);
  if (!state) {
    state = { msg: [], room: [], react: [], typing: [] };
    rateLimits.set(socketId, state);
  }
  const now = Date.now();
  const timestamps = state[bucket].filter((t) => now - t < windowMs);
  if (timestamps.length >= maxCount) {
    state[bucket] = timestamps;
    return false;
  }
  timestamps.push(now);
  state[bucket] = timestamps;
  return true;
}

function getUniqueOnlineCount() {
  const seen = new Set();
  for (const user of users.values()) {
    seen.add(user.clientId || user.socketId);
  }
  return seen.size;
}

function serializeMember(member) {
  return {
    socketId: member.socketId,
    clientId: member.clientId,
    name: member.name,
    color: member.color,
    isHost: member.isHost,
    inVoice: member.inVoice,
    muted: member.muted,
    joinedAt: member.joinedAt,
  };
}

function serializeRoomSummary(room) {
  const members = Array.from(room.members.values());
  const voiceCount = members.filter((m) => m.inVoice).length;
  return {
    id: room.id,
    title: room.title,
    topic: room.topic,
    category: room.category,
    hostName: room.hostName,
    hostColor: room.hostColor,
    memberCount: members.length,
    maxUsers: room.maxUsers,
    isLocked: Boolean(room.passcodeHash),
    voiceCount,
    createdAt: room.createdAt,
    lastActivityAt: room.lastActivityAt,
    previewMembers: members.slice(0, 4).map((m) => ({
      name: m.name,
      color: m.color,
    })),
  };
}

function getLobbySnapshot() {
  const list = Array.from(rooms.values())
    .sort((a, b) => {
      if (b.members.size !== a.members.size) {
        return b.members.size - a.members.size;
      }
      return b.createdAt - a.createdAt;
    })
    .map(serializeRoomSummary);
  return {
    rooms: list,
    onlineUsers: getUniqueOnlineCount(),
    siteLock: serializePublicSiteLock(),
  };
}

function broadcastLobby() {
  io.emit('lobby:update', getLobbySnapshot());
}

function getRoomTypingList(room) {
  const names = [];
  for (const socketId of room.typingSocketIds) {
    const member = room.members.get(socketId);
    if (member) {
      names.push({ socketId: member.socketId, name: member.name });
    } else {
      room.typingSocketIds.delete(socketId);
    }
  }
  return names;
}

function addSystemMessage(room, text) {
  const msg = {
    id: crypto.randomUUID(),
    type: 'system',
    text,
    createdAt: Date.now(),
  };
  pushRoomMessage(room, msg);
  io.to(`room:${room.id}`).emit('room:message', { message: msg });
  return msg;
}

function pushRoomMessage(room, msg) {
  room.messages.push(msg);
  if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
    room.messages.splice(0, room.messages.length - MAX_MESSAGES_PER_ROOM);
  }
  room.lastActivityAt = Date.now();
}

function serializeReactions(reactionsMap) {
  const out = {};
  for (const [emoji, clientSet] of reactionsMap.entries()) {
    if (clientSet.size > 0) {
      out[emoji] = Array.from(clientSet);
    }
  }
  return out;
}

function serializeMessage(msg) {
  if (msg.type === 'system') return msg;
  return {
    id: msg.id,
    type: 'chat',
    senderClientId: msg.senderClientId,
    senderSocketId: msg.senderSocketId,
    senderName: msg.senderName,
    senderColor: msg.senderColor,
    senderIsHost: msg.senderIsHost,
    text: msg.text,
    createdAt: msg.createdAt,
    reactions: serializeReactions(msg.reactions),
  };
}

function clearRoomDeleteTimer(room) {
  if (room.deleteTimer) {
    clearTimeout(room.deleteTimer);
    room.deleteTimer = null;
  }
}

function loadArchivedRooms() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) {
      archivedRooms = [];
      return;
    }
    const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      archivedRooms = parsed.slice(0, MAX_ARCHIVED_ROOMS);
    }
  } catch (err) {
    console.error('Failed to load room history:', err.message);
    archivedRooms = [];
  }
}

function saveArchivedRooms() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpPath = `${HISTORY_FILE}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(archivedRooms, null, 2), 'utf8');
    fs.renameSync(tmpPath, HISTORY_FILE);
  } catch (err) {
    console.error('Failed to save room history:', err.message);
  }
}

function serializeArchiveReactions(reactionsMap) {
  const counts = {};
  if (reactionsMap && typeof reactionsMap.entries === 'function') {
    for (const [emoji, set] of reactionsMap.entries()) {
      if (set.size > 0) counts[emoji] = set.size;
    }
  }
  return counts;
}

function serializeArchiveMessage(msg) {
  if (msg.type === 'system') {
    return {
      id: msg.id,
      type: 'system',
      text: msg.text,
      createdAt: msg.createdAt,
    };
  }
  return {
    id: msg.id,
    type: 'chat',
    senderName: msg.senderName,
    senderColor: msg.senderColor,
    senderIsHost: Boolean(msg.senderIsHost),
    text: msg.text,
    createdAt: msg.createdAt,
    reactions: serializeArchiveReactions(msg.reactions),
  };
}

function serializeArchiveSummary(entry) {
  return {
    archiveId: entry.archiveId,
    roomId: entry.roomId,
    title: entry.title,
    topic: entry.topic,
    category: entry.category,
    hostName: entry.hostName,
    maxUsers: entry.maxUsers,
    wasPasscodeProtected: Boolean(entry.wasPasscodeProtected),
    createdAt: entry.createdAt,
    endedAt: entry.endedAt,
    endedReason: entry.endedReason,
    chatMessageCount: entry.chatMessageCount,
    totalMessageCount: entry.totalMessageCount,
    participants: entry.participants || [],
  };
}

function archiveRoom(room, endedReason) {
  if (!room || room.archived) return;
  room.archived = true;

  const messages = Array.isArray(room.messages) ? room.messages.map(serializeArchiveMessage) : [];
  const chatMessageCount = messages.filter((m) => m.type === 'chat').length;
  const participants = Array.from(room.participantHistory || []);
  if (room.hostName && !participants.includes(room.hostName)) {
    participants.unshift(room.hostName);
  }

  const entry = {
    archiveId: crypto.randomUUID(),
    roomId: room.id,
    title: room.title,
    topic: room.topic,
    category: room.category,
    hostName: room.hostName,
    maxUsers: room.maxUsers,
    wasPasscodeProtected: Boolean(room.passcodeHash),
    createdAt: room.createdAt,
    endedAt: Date.now(),
    endedReason: cleanSingleLine(endedReason, 80) || 'Room ended',
    chatMessageCount,
    totalMessageCount: messages.length,
    participants,
    messages,
  };

  archivedRooms.unshift(entry);
  if (archivedRooms.length > MAX_ARCHIVED_ROOMS) {
    archivedRooms.length = MAX_ARCHIVED_ROOMS;
  }
  saveArchivedRooms();
}

function loadSiteLock() {
  try {
    if (!fs.existsSync(LOCK_FILE)) return;
    const raw = fs.readFileSync(LOCK_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.locked === 'boolean') {
      siteLock.locked = parsed.locked;
      siteLock.reason = typeof parsed.reason === 'string' ? cleanSingleLine(parsed.reason, 160) : '';
      siteLock.lockedAt = parsed.lockedAt || null;
      siteLock.lockedBy = parsed.lockedBy || null;
    }
  } catch (err) {
    console.error('Failed to load site lock state:', err.message);
  }
}

function saveSiteLock() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpPath = `${LOCK_FILE}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(siteLock, null, 2), 'utf8');
    fs.renameSync(tmpPath, LOCK_FILE);
  } catch (err) {
    console.error('Failed to save site lock state:', err.message);
  }
}

loadSiteLock();
loadArchivedRooms();

function scheduleEmptyRoomDelete(room) {
  clearRoomDeleteTimer(room);
  room.deleteTimer = setTimeout(() => {
    const current = rooms.get(room.id);
    if (current && current.members.size === 0) {
      archiveRoom(current, 'Room became empty');
      rooms.delete(room.id);
      broadcastLobby();
    }
  }, EMPTY_ROOM_GRACE_MS);
}

function syncRoomHostFlags(room) {
  let hostMember = null;
  for (const member of room.members.values()) {
    if (member.clientId === room.hostClientId) {
      member.isHost = true;
      hostMember = member;
    } else {
      member.isHost = false;
    }
  }
  if (hostMember) {
    room.hostName = hostMember.name;
    room.hostColor = hostMember.color;
  }
  return hostMember;
}

function removeUserFromCurrentRoom(socket, { reason = 'left', silent = false } = {}) {
  const session = users.get(socket.id);
  if (!session || !session.roomId) return;

  const room = rooms.get(session.roomId);
  const oldRoomId = session.roomId;
  session.roomId = null;
  socket.leave(`room:${oldRoomId}`);

  if (!room) return;

  const member = room.members.get(socket.id);
  if (!member) return;

  const wasHost = member.clientId === room.hostClientId;
  const wasInVoice = member.inVoice;

  room.members.delete(socket.id);
  room.typingSocketIds.delete(socket.id);

  if (wasInVoice) {
    io.to(`room:${room.id}`).emit('voice:user-left', { socketId: socket.id });
  }

  let newHostSocketId = null;
  let newHostName = null;

  if (room.members.size === 0) {
    scheduleEmptyRoomDelete(room);
  } else if (wasHost && reason !== 'replaced') {
    const sorted = Array.from(room.members.values()).sort((a, b) => a.joinedAt - b.joinedAt);
    const nextHost = sorted[0];
    room.hostClientId = nextHost.clientId;
    room.hostName = nextHost.name;
    room.hostColor = nextHost.color;
    syncRoomHostFlags(room);
    newHostSocketId = nextHost.socketId;
    newHostName = nextHost.name;
  }

  if (!silent) {
    io.to(`room:${room.id}`).emit('room:member-left', {
      socketId: socket.id,
      clientId: member.clientId,
      name: member.name,
      newHostSocketId,
      newHostName,
    });
    io.to(`room:${room.id}`).emit('room:typing', {
      typingUsers: getRoomTypingList(room),
    });

    if (reason === 'kicked') {
      addSystemMessage(room, `${member.name} was removed by the host`);
    } else if (reason !== 'replaced') {
      addSystemMessage(room, `${member.name} left the room`);
    }

    if (newHostName) {
      addSystemMessage(room, `${newHostName} is now the host`);
    }
  }

  broadcastLobby();
}

function enterRoom(socket, room, { announce = true } = {}) {
  const session = users.get(socket.id);
  if (!session) return null;

  clearRoomDeleteTimer(room);

  // If this user was in another room, remove them cleanly first
  if (session.roomId && session.roomId !== room.id) {
    removeUserFromCurrentRoom(socket, { reason: 'left' });
  }

  // Replace any stale socket with the same clientId inside this room (e.g. refresh/reconnect)
  let replacedSameClient = false;
  for (const [existingSocketId, existingMember] of room.members.entries()) {
    if (existingMember.clientId === session.clientId && existingSocketId !== socket.id) {
      replacedSameClient = true;
      if (existingMember.inVoice) {
        io.to(`room:${room.id}`).emit('voice:user-left', { socketId: existingSocketId });
      }
      room.members.delete(existingSocketId);
      room.typingSocketIds.delete(existingSocketId);
      const oldSession = users.get(existingSocketId);
      if (oldSession && oldSession.roomId === room.id) {
        oldSession.roomId = null;
      }
      const oldSocket = io.sockets.sockets.get(existingSocketId);
      if (oldSocket) {
        oldSocket.leave(`room:${room.id}`);
        oldSocket.emit('room:closed', {
          roomId: room.id,
          reason: 'Opened in another tab or refreshed.',
        });
      }
    }
  }

  const isHost = room.hostClientId === session.clientId || room.members.size === 0;
  if (isHost && room.hostClientId !== session.clientId) {
    room.hostClientId = session.clientId;
  }

  const member = {
    socketId: socket.id,
    clientId: session.clientId,
    name: session.name,
    color: session.color,
    isHost,
    inVoice: false,
    muted: false,
    joinedAt: Date.now(),
  };

  room.members.set(socket.id, member);
  if (!room.participantHistory) room.participantHistory = new Set();
  room.participantHistory.add(member.name);
  syncRoomHostFlags(room);
  session.roomId = room.id;
  socket.join(`room:${room.id}`);

  const voicePeers = Array.from(room.members.values())
    .filter((m) => m.inVoice)
    .map(serializeMember);

  socket.emit('room:state', {
    room: serializeRoomSummary(room),
    messages: room.messages.map(serializeMessage),
    members: Array.from(room.members.values())
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map(serializeMember),
    voicePeers,
    typingUsers: getRoomTypingList(room),
    selfSocketId: socket.id,
    siteLock: serializePublicSiteLock(),
  });

  if (!replacedSameClient) {
    socket.to(`room:${room.id}`).emit('room:member-joined', {
      member: serializeMember(member),
    });
    if (announce) {
      addSystemMessage(room, `${member.name} joined the room`);
    }
  } else {
    socket.to(`room:${room.id}`).emit('room:member-joined', {
      member: serializeMember(member),
    });
  }

  broadcastLobby();
  return member;
}

// REST endpoints
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    rooms: rooms.size,
    onlineUsers: getUniqueOnlineCount(),
    siteLocked: siteLock.locked,
  });
});

app.get('/api/rooms', (req, res) => {
  res.json(getLobbySnapshot());
});

app.get('/api/rooms/:id', (req, res) => {
  const room = rooms.get(String(req.params.id || '').toLowerCase());
  if (!room) {
    return res.status(404).json({ error: 'Room not found' });
  }
  return res.json({ room: serializeRoomSummary(room) });
});

// Admin REST endpoints
app.get('/api/admin/me', (req, res) => {
  const session = getAdminSession(req);
  if (!session) {
    return res.json({ authenticated: false });
  }
  return res.json({ authenticated: true, username: session.username });
});

app.post('/api/admin/login', (req, res) => {
  if (!checkSameOrigin(req)) {
    return res.status(403).json({ ok: false, error: 'Cross-origin request denied.' });
  }
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (!checkAdminLoginLimit(ip)) {
    return res.status(429).json({
      ok: false,
      error: 'Too many failed attempts. Try again in 15 minutes.',
    });
  }

  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  const userOk = safeStringEqual(username, ADMIN_USERNAME);
  const passOk = verifyPasscode(password, ADMIN_PASSWORD_HASH);
  if (!userOk || !passOk) {
    recordAdminLoginFailure(ip);
    return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
  }

  adminLoginAttempts.delete(ip);
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(token);
  const now = Date.now();
  adminSessions.set(tokenHash, {
    username: ADMIN_USERNAME,
    createdAt: now,
    expiresAt: now + ADMIN_SESSION_TTL_MS,
  });

  setAdminSessionCookie(req, res, token);
  return res.json({ ok: true, username: ADMIN_USERNAME });
});

app.post('/api/admin/logout', (req, res) => {
  if (!checkSameOrigin(req)) {
    return res.status(403).json({ ok: false, error: 'Cross-origin request denied.' });
  }
  const session = getAdminSession(req);
  if (session) {
    adminSessions.delete(session.tokenHash);
  }
  clearAdminSessionCookie(req, res);
  return res.json({ ok: true });
});

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const roomList = Array.from(rooms.values())
    .sort((a, b) => {
      if (b.members.size !== a.members.size) return b.members.size - a.members.size;
      return b.createdAt - a.createdAt;
    })
    .map(serializeRoomSummary);

  const totalVoiceUsers = roomList.reduce((acc, r) => acc + r.voiceCount, 0);

  return res.json({
    ok: true,
    username: req.adminSession.username,
    siteLock: serializeAdminSiteLock(),
    stats: {
      onlineUsers: getUniqueOnlineCount(),
      roomCount: roomList.length,
      voiceUsers: totalVoiceUsers,
      archivedRoomCount: archivedRooms.length,
    },
    rooms: roomList,
  });
});

app.get('/api/admin/history', requireAdmin, (req, res) => {
  return res.json({
    ok: true,
    archives: archivedRooms.map(serializeArchiveSummary),
  });
});

app.get('/api/admin/history/:archiveId', requireAdmin, (req, res) => {
  const archiveId = String(req.params.archiveId || '').trim();
  const entry = archivedRooms.find((a) => a.archiveId === archiveId);
  if (!entry) {
    return res.status(404).json({ ok: false, error: 'Saved chat history not found.' });
  }
  return res.json({ ok: true, archive: entry });
});

app.delete('/api/admin/history/:archiveId', requireAdmin, (req, res) => {
  const archiveId = String(req.params.archiveId || '').trim();
  const idx = archivedRooms.findIndex((a) => a.archiveId === archiveId);
  if (idx === -1) {
    return res.status(404).json({ ok: false, error: 'Saved chat history not found.' });
  }
  archivedRooms.splice(idx, 1);
  saveArchivedRooms();
  return res.json({ ok: true });
});

app.delete('/api/admin/history', requireAdmin, (req, res) => {
  archivedRooms = [];
  saveArchivedRooms();
  return res.json({ ok: true });
});

app.post('/api/admin/lock', requireAdmin, (req, res) => {
  if (typeof req.body?.locked !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'Expected boolean "locked" field.' });
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
  applySiteLock(req.body.locked, reason, req.adminSession.username);
  return res.json({
    ok: true,
    siteLock: serializeAdminSiteLock(),
  });
});

app.delete('/api/admin/rooms/:id', requireAdmin, (req, res) => {
  const roomId = cleanSingleLine(req.params.id, 16).toLowerCase();
  const closed = forceCloseRoomById(
    roomId,
    'This room was closed by an administrator.',
    `Closed by admin (${req.adminSession.username})`
  );
  if (!closed) {
    return res.status(404).json({ ok: false, error: 'Room not found.' });
  }
  return res.json({ ok: true });
});

// Separate admin page route
app.get('/admin', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Socket.IO handlers
io.on('connection', (socket) => {
  const initialSession = {
    socketId: socket.id,
    clientId: crypto.randomUUID(),
    name: 'Student',
    color: randomColor(),
    roomId: null,
  };
  users.set(socket.id, initialSession);

  socket.emit('identity:ready', {
    clientId: initialSession.clientId,
    name: initialSession.name,
    color: initialSession.color,
    socketId: socket.id,
    siteLock: serializePublicSiteLock(),
  });
  broadcastLobby();

  socket.on('identity:set', (payload = {}, ack) => {
    const session = users.get(socket.id);
    if (!session) return ack?.({ ok: false, error: 'Session expired.' });

    const clientId = cleanSingleLine(payload.clientId, 64);
    if (clientId && /^[a-zA-Z0-9_-]{8,64}$/.test(clientId)) {
      session.clientId = clientId;
    }

    const nextName = cleanSingleLine(payload.name, 24);
    if (nextName.length >= 1) {
      session.name = nextName;
    }

    if (typeof payload.color === 'string' && ALLOWED_COLORS.includes(payload.color)) {
      session.color = payload.color;
    }

    if (session.roomId) {
      const room = rooms.get(session.roomId);
      const member = room?.members.get(socket.id);
      if (room && member) {
        const previousName = member.name;
        member.name = session.name;
        member.color = session.color;
        if (!room.participantHistory) room.participantHistory = new Set();
        room.participantHistory.add(member.name);
        if (member.isHost) {
          room.hostName = member.name;
          room.hostColor = member.color;
        }
        io.to(`room:${room.id}`).emit('room:member-updated', {
          socketId: socket.id,
          name: member.name,
          color: member.color,
          inVoice: member.inVoice,
          muted: member.muted,
        });
        if (previousName !== member.name) {
          addSystemMessage(room, `${previousName} is now known as ${member.name}`);
        }
        broadcastLobby();
      }
    }

    broadcastLobby();
    ack?.({
      ok: true,
      identity: {
        clientId: session.clientId,
        name: session.name,
        color: session.color,
        socketId: socket.id,
      },
    });
  });

  socket.on('room:create', (payload = {}, ack) => {
    const session = users.get(socket.id);
    if (!session) return ack?.({ ok: false, error: 'Session expired.' });

    if (siteLock.locked) {
      return ack?.({ ok: false, code: 'SITE_LOCKED', error: getLockedErrorMessage() });
    }

    if (!checkRateLimit(socket.id, 'room', 4, 60000)) {
      return ack?.({ ok: false, error: 'You are creating rooms too fast. Wait a moment.' });
    }

    if (rooms.size >= MAX_ROOMS) {
      return ack?.({ ok: false, error: 'Lobby is at full capacity right now.' });
    }

    const title = cleanSingleLine(payload.title, 48);
    if (title.length < 2) {
      return ack?.({ ok: false, error: 'Room title must be at least 2 characters.' });
    }

    const topic = cleanSingleLine(payload.topic, 120);
    const category = ALLOWED_CATEGORIES.includes(payload.category) ? payload.category : 'General';
    const rawMax = Number(payload.maxUsers);
    const maxUsers = Number.isFinite(rawMax)
      ? Math.max(MIN_ROOM_CAPACITY, Math.min(MAX_ROOM_CAPACITY, Math.round(rawMax)))
      : DEFAULT_ROOM_CAPACITY;

    const rawPasscode = cleanSingleLine(payload.passcode, 32);
    const passcodeHash = rawPasscode ? hashPasscode(rawPasscode) : null;

    let roomId = generateRoomId();
    while (rooms.has(roomId)) {
      roomId = generateRoomId();
    }

    const room = {
      id: roomId,
      title,
      topic,
      category,
      maxUsers,
      passcodeHash,
      hostClientId: session.clientId,
      hostName: session.name,
      hostColor: session.color,
      members: new Map(),
      participantHistory: new Set([session.name]),
      messages: [],
      typingSocketIds: new Set(),
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      deleteTimer: null,
      archived: false,
    };

    rooms.set(roomId, room);
    addSystemMessage(room, `${session.name} opened this room`);
    enterRoom(socket, room, { announce: false });

    return ack?.({ ok: true, room: serializeRoomSummary(room) });
  });

  socket.on('room:join', (payload = {}, ack) => {
    const session = users.get(socket.id);
    if (!session) return ack?.({ ok: false, error: 'Session expired.' });

    const roomId = cleanSingleLine(payload.roomId, 16).toLowerCase();
    const room = rooms.get(roomId);
    if (!room) {
      return ack?.({ ok: false, code: 'NOT_FOUND', error: 'That room does not exist or has closed.' });
    }

    const alreadyMemberByClient = Array.from(room.members.values()).some(
      (m) => m.clientId === session.clientId
    );

    if (!alreadyMemberByClient && room.members.size >= room.maxUsers) {
      return ack?.({ ok: false, code: 'FULL', error: 'This room is currently full.' });
    }

    if (room.passcodeHash && !alreadyMemberByClient) {
      const passcode = typeof payload.passcode === 'string' ? payload.passcode.trim() : '';
      if (!passcode) {
        return ack?.({
          ok: false,
          code: 'PASSCODE_REQUIRED',
          error: 'Enter the room passcode to join.',
          roomTitle: room.title,
        });
      }
      if (!verifyPasscode(passcode, room.passcodeHash)) {
        return ack?.({
          ok: false,
          code: 'INVALID_PASSCODE',
          error: 'Incorrect passcode. Please try again.',
          roomTitle: room.title,
        });
      }
    }

    enterRoom(socket, room, { announce: true });
    return ack?.({ ok: true, room: serializeRoomSummary(room) });
  });

  socket.on('room:leave', (_payload, ack) => {
    removeUserFromCurrentRoom(socket, { reason: 'left' });
    ack?.({ ok: true });
  });

  socket.on('room:close', (_payload, ack) => {
    const session = users.get(socket.id);
    if (!session || !session.roomId) return ack?.({ ok: false, error: 'Not in a room.' });

    const room = rooms.get(session.roomId);
    if (!room) return ack?.({ ok: false, error: 'Room not found.' });

    if (room.hostClientId !== session.clientId) {
      return ack?.({ ok: false, error: 'Only the host can close this room.' });
    }

    const roomId = room.id;
    forceCloseRoomById(
      roomId,
      `${session.name} closed this room.`,
      `Closed by host (${session.name})`
    );
    return ack?.({ ok: true });
  });

  socket.on('room:kick', (payload = {}, ack) => {
    const session = users.get(socket.id);
    if (!session || !session.roomId) return ack?.({ ok: false, error: 'Not in a room.' });

    const room = rooms.get(session.roomId);
    if (!room || room.hostClientId !== session.clientId) {
      return ack?.({ ok: false, error: 'Only the host can remove members.' });
    }

    const targetSocketId = typeof payload.targetSocketId === 'string' ? payload.targetSocketId : '';
    if (!targetSocketId || targetSocketId === socket.id || !room.members.has(targetSocketId)) {
      return ack?.({ ok: false, error: 'Member not found.' });
    }

    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (targetSocket) {
      targetSocket.emit('room:kicked', {
        roomId: room.id,
        reason: 'You were removed from the room by the host.',
      });
      removeUserFromCurrentRoom(targetSocket, { reason: 'kicked' });
    } else {
      room.members.delete(targetSocketId);
      broadcastLobby();
    }
    return ack?.({ ok: true });
  });

  socket.on('chat:message', (payload = {}, ack) => {
    const session = users.get(socket.id);
    if (!session || !session.roomId) return ack?.({ ok: false, error: 'Join a room first.' });

    if (siteLock.locked) {
      return ack?.({ ok: false, code: 'SITE_LOCKED', error: getLockedErrorMessage() });
    }

    const room = rooms.get(session.roomId);
    const member = room?.members.get(socket.id);
    if (!room || !member) return ack?.({ ok: false, error: 'Room unavailable.' });

    if (!checkRateLimit(socket.id, 'msg', 8, 4000)) {
      return ack?.({ ok: false, error: 'Slow down a bit before sending another message.' });
    }

    const text = cleanText(payload.text, 1000);
    if (!text) return ack?.({ ok: false, error: 'Message cannot be empty.' });

    const msg = {
      id: crypto.randomUUID(),
      type: 'chat',
      senderClientId: member.clientId,
      senderSocketId: member.socketId,
      senderName: member.name,
      senderColor: member.color,
      senderIsHost: member.isHost,
      text,
      createdAt: Date.now(),
      reactions: new Map(),
    };

    pushRoomMessage(room, msg);
    room.typingSocketIds.delete(socket.id);
    io.to(`room:${room.id}`).emit('room:typing', { typingUsers: getRoomTypingList(room) });
    io.to(`room:${room.id}`).emit('room:message', { message: serializeMessage(msg) });

    return ack?.({ ok: true, id: msg.id });
  });

  socket.on('chat:typing', (payload = {}) => {
    if (siteLock.locked) return;
    const session = users.get(socket.id);
    if (!session || !session.roomId) return;

    const room = rooms.get(session.roomId);
    if (!room || !room.members.has(socket.id)) return;

    const isTyping = Boolean(payload.isTyping);
    const hadTyping = room.typingSocketIds.has(socket.id);
    if (isTyping) {
      if (!checkRateLimit(socket.id, 'typing', 15, 5000)) return;
      room.typingSocketIds.add(socket.id);
    } else {
      room.typingSocketIds.delete(socket.id);
    }

    if (hadTyping !== isTyping) {
      socket.to(`room:${room.id}`).emit('room:typing', {
        typingUsers: getRoomTypingList(room),
      });
    }
  });

  socket.on('chat:react', (payload = {}, ack) => {
    if (siteLock.locked) {
      return ack?.({ ok: false, code: 'SITE_LOCKED', error: getLockedErrorMessage() });
    }
    const session = users.get(socket.id);
    if (!session || !session.roomId) return ack?.({ ok: false });

    const room = rooms.get(session.roomId);
    if (!room || !room.members.has(socket.id)) return ack?.({ ok: false });

    if (!checkRateLimit(socket.id, 'react', 15, 5000)) return ack?.({ ok: false });

    const emoji = typeof payload.emoji === 'string' ? payload.emoji : '';
    const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
    if (!ALLOWED_REACTIONS.has(emoji) || !messageId) return ack?.({ ok: false });

    const msg = room.messages.find((m) => m.id === messageId && m.type === 'chat');
    if (!msg) return ack?.({ ok: false });

    let set = msg.reactions.get(emoji);
    if (!set) {
      set = new Set();
      msg.reactions.set(emoji, set);
    }
    if (set.has(session.clientId)) {
      set.delete(session.clientId);
      if (set.size === 0) msg.reactions.delete(emoji);
    } else {
      set.add(session.clientId);
    }

    io.to(`room:${room.id}`).emit('room:message-reactions', {
      messageId: msg.id,
      reactions: serializeReactions(msg.reactions),
    });

    return ack?.({ ok: true });
  });

  // WebRTC Voice Signaling
  socket.on('voice:join', (_payload, ack) => {
    if (siteLock.locked) {
      return ack?.({ ok: false, code: 'SITE_LOCKED', error: getLockedErrorMessage() });
    }
    const session = users.get(socket.id);
    if (!session || !session.roomId) return ack?.({ ok: false, error: 'Join a room first.' });

    const room = rooms.get(session.roomId);
    const member = room?.members.get(socket.id);
    if (!room || !member) return ack?.({ ok: false, error: 'Room unavailable.' });

    if (!member.inVoice) {
      member.inVoice = true;
      member.muted = false;
      const existingPeers = Array.from(room.members.values())
        .filter((m) => m.inVoice && m.socketId !== socket.id)
        .map(serializeMember);

      io.to(`room:${room.id}`).emit('voice:user-joined', {
        peer: serializeMember(member),
      });
      broadcastLobby();
      return ack?.({ ok: true, peers: existingPeers });
    }

    const existingPeers = Array.from(room.members.values())
      .filter((m) => m.inVoice && m.socketId !== socket.id)
      .map(serializeMember);
    return ack?.({ ok: true, peers: existingPeers });
  });

  socket.on('voice:leave', () => {
    const session = users.get(socket.id);
    if (!session || !session.roomId) return;

    const room = rooms.get(session.roomId);
    const member = room?.members.get(socket.id);
    if (!room || !member || !member.inVoice) return;

    member.inVoice = false;
    member.muted = false;
    io.to(`room:${room.id}`).emit('voice:user-left', { socketId: socket.id });
    broadcastLobby();
  });

  socket.on('voice:mute', (payload = {}) => {
    const session = users.get(socket.id);
    if (!session || !session.roomId) return;

    const room = rooms.get(session.roomId);
    const member = room?.members.get(socket.id);
    if (!room || !member || !member.inVoice) return;

    member.muted = Boolean(payload.muted);
    io.to(`room:${room.id}`).emit('voice:user-muted', {
      socketId: socket.id,
      muted: member.muted,
    });
  });

  socket.on('voice:signal', (payload = {}) => {
    if (siteLock.locked) return;
    const session = users.get(socket.id);
    if (!session || !session.roomId) return;

    const room = rooms.get(session.roomId);
    const sender = room?.members.get(socket.id);
    const targetSocketId = typeof payload.targetSocketId === 'string' ? payload.targetSocketId : '';
    const target = room?.members.get(targetSocketId);

    if (!room || !sender?.inVoice || !target?.inVoice) return;
    if (!payload.signal || typeof payload.signal !== 'object') return;

    io.to(targetSocketId).emit('voice:signal', {
      fromSocketId: socket.id,
      signal: payload.signal,
    });
  });

  socket.on('disconnect', () => {
    removeUserFromCurrentRoom(socket, { reason: 'disconnect' });
    users.delete(socket.id);
    rateLimits.delete(socket.id);
    broadcastLobby();
  });
});

function getLocalLanIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return null;
}

server.listen(PORT, HOST, () => {
  const lanIp = getLocalLanIp();
  console.log(`kchat server running at http://localhost:${PORT}`);
  if (lanIp) {
    console.log(`Network access: http://${lanIp}:${PORT}`);
  }
  console.log(`Admin panel: http://localhost:${PORT}/admin`);
  console.log(`Admin username: ${ADMIN_USERNAME}`);
  if (ADMIN_PASSWORD_GENERATED) {
    console.log(`Admin password (generated for this run): ${ADMIN_PASSWORD_RAW}`);
    console.log('Set ADMIN_USERNAME and ADMIN_PASSWORD env vars to use fixed credentials.');
  } else {
    console.log('Admin credentials loaded from environment / .env.');
  }
  console.log(`Data directory: ${DATA_DIR}`);
});

let shuttingDown = false;
function handleShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, archiving ${rooms.size} active room(s) before exit...`);
  for (const room of rooms.values()) {
    clearRoomDeleteTimer(room);
    archiveRoom(room, 'Server restarted');
  }
  saveSiteLock();
  io.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 4000).unref();
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));
