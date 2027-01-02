import { DurableObject } from 'cloudflare:workers';

const MAX_ROOMS = 100;
const MAX_MESSAGES_PER_ROOM = 500;
const MAX_ARCHIVED_ROOMS = 200;
const MAX_ROOM_CAPACITY = 50;
const MIN_ROOM_CAPACITY = 2;
const DEFAULT_ROOM_CAPACITY = 16;
const EMPTY_ROOM_GRACE_MS = 15000;

const ADMIN_COOKIE_NAME = 'kchat_admin_session';
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const ADMIN_LOGIN_MAX_ATTEMPTS = 8;
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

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

const encoder = new TextEncoder();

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

function randomInt(max) {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] % max;
}

function randomColor() {
  return ALLOWED_COLORS[randomInt(ALLOWED_COLORS.length)];
}

function generateRoomId() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let id = '';
  for (let i = 0; i < 6; i++) {
    id += alphabet[randomInt(alphabet.length)];
  }
  return id;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const clean = String(hex || '');
  if (clean.length % 2 !== 0) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const val = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(val)) return null;
    out[i] = val;
  }
  return out;
}

function randomToken(byteLen = 32) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEqualBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function safeEqualString(a, b) {
  return safeEqualBytes(encoder.encode(String(a || '')), encoder.encode(String(b || '')));
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(str || '')));
  return bytesToHex(new Uint8Array(digest));
}

async function pbkdf2Hex(secret, saltBytes, iterations = 100000) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    key,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashSecret(secret) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const digestHex = await pbkdf2Hex(secret, salt);
  return `pbkdf2:${bytesToHex(salt)}:${digestHex}`;
}

async function verifySecret(secret, storedHash) {
  if (!storedHash) return true;
  if (typeof secret !== 'string' || !secret) return false;
  const parts = String(storedHash).split(':');
  if (parts.length !== 3 || parts[0] !== 'pbkdf2') return false;
  const saltBytes = hexToBytes(parts[1]);
  const expectedBytes = hexToBytes(parts[2]);
  if (!saltBytes || !expectedBytes) return false;
  const derivedHex = await pbkdf2Hex(secret, saltBytes);
  return safeEqualBytes(hexToBytes(derivedHex), expectedBytes);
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

function isSecureRequest(request) {
  try {
    const url = new URL(request.url);
    return url.protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https';
  } catch {
    return false;
  }
}

function makeCookieHeader(request, token, maxAgeSec) {
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecureRequest(request)) parts.push('Secure');
  return parts.join('; ');
}

function checkSameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const reqUrl = new URL(request.url);
    const originUrl = new URL(origin);
    return originUrl.host === reqUrl.host;
  } catch {
    return false;
  }
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function parseJson(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class KchatHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.sql = ctx.storage.sql;
    this.rateLimits = new Map();

    // Handle lightweight ping/pong heartbeats without waking the DO from hibernation
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    this.initSchema();
  }

  initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'General',
        max_users INTEGER NOT NULL DEFAULT 16,
        passcode_hash TEXT,
        host_client_id TEXT NOT NULL,
        host_name TEXT NOT NULL,
        host_color TEXT NOT NULL,
        participant_history TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        empty_since INTEGER
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        type TEXT NOT NULL,
        sender_client_id TEXT,
        sender_socket_id TEXT,
        sender_name TEXT,
        sender_color TEXT,
        sender_is_host INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        reactions TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_room_created
        ON messages (room_id, created_at);

      CREATE TABLE IF NOT EXISTS archived_rooms (
        archive_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'General',
        host_name TEXT NOT NULL,
        max_users INTEGER NOT NULL DEFAULT 16,
        was_passcode_protected INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        ended_reason TEXT NOT NULL,
        chat_message_count INTEGER NOT NULL DEFAULT 0,
        total_message_count INTEGER NOT NULL DEFAULT 0,
        participants TEXT NOT NULL DEFAULT '[]',
        messages TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_archived_ended_at
        ON archived_rooms (ended_at DESC);

      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_login_attempts (
        ip TEXT PRIMARY KEY,
        attempts TEXT NOT NULL DEFAULT '[]'
      );
    `);
  }

  // ---------- Helpers: Rate limiting & Auth ----------

  checkRateLimit(socketId, bucket, maxCount, windowMs) {
    let state = this.rateLimits.get(socketId);
    if (!state) {
      state = { msg: [], room: [], react: [], typing: [] };
      this.rateLimits.set(socketId, state);
    }
    const now = Date.now();
    const recent = state[bucket].filter((t) => now - t < windowMs);
    if (recent.length >= maxCount) {
      state[bucket] = recent;
      return false;
    }
    recent.push(now);
    state[bucket] = recent;
    return true;
  }

  getAdminUsername() {
    return String(this.env.ADMIN_USERNAME || 'admin').trim();
  }

  isAdminConfigured() {
    return Boolean(this.env.ADMIN_PASSWORD || this.env.ADMIN_PASSWORD_HASH);
  }

  async verifyAdminPassword(password) {
    if (this.env.ADMIN_PASSWORD) {
      return safeEqualString(password, this.env.ADMIN_PASSWORD);
    }
    if (this.env.ADMIN_PASSWORD_HASH) {
      return verifySecret(password, this.env.ADMIN_PASSWORD_HASH);
    }
    return false;
  }

  async getAdminSession(request) {
    const cookies = parseCookies(request.headers.get('cookie'));
    const token = cookies[ADMIN_COOKIE_NAME];
    if (!token) return null;
    const tokenHash = await sha256Hex(token);
    const rows = this.sql
      .exec('SELECT token_hash, username, created_at, expires_at FROM admin_sessions WHERE token_hash = ?', tokenHash)
      .toArray();
    const row = rows[0];
    if (!row) return null;
    if (Date.now() > row.expires_at) {
      this.sql.exec('DELETE FROM admin_sessions WHERE token_hash = ?', tokenHash);
      return null;
    }
    return { tokenHash: row.token_hash, username: row.username };
  }

  checkAdminLoginLimit(ip) {
    const now = Date.now();
    const row = this.sql
      .exec('SELECT attempts FROM admin_login_attempts WHERE ip = ?', ip)
      .toArray()[0];
    const recent = parseJson(row?.attempts, []).filter((t) => now - t < ADMIN_LOGIN_WINDOW_MS);
    if (recent.length === 0 && row) {
      this.sql.exec('DELETE FROM admin_login_attempts WHERE ip = ?', ip);
    } else if (row) {
      this.sql.exec('UPDATE admin_login_attempts SET attempts = ? WHERE ip = ?', JSON.stringify(recent), ip);
    }
    return recent.length < ADMIN_LOGIN_MAX_ATTEMPTS;
  }

  recordAdminLoginFailure(ip) {
    const now = Date.now();
    const row = this.sql
      .exec('SELECT attempts FROM admin_login_attempts WHERE ip = ?', ip)
      .toArray()[0];
    const recent = parseJson(row?.attempts, []).filter((t) => now - t < ADMIN_LOGIN_WINDOW_MS);
    recent.push(now);
    this.sql.exec(
      'INSERT INTO admin_login_attempts (ip, attempts) VALUES (?, ?) ON CONFLICT(ip) DO UPDATE SET attempts = excluded.attempts',
      ip,
      JSON.stringify(recent)
    );
  }

  // ---------- Helpers: Site Lock ----------

  getSiteLock() {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = 'site_lock'").toArray()[0];
    if (!row) {
      return { locked: false, reason: '', lockedAt: null, lockedBy: null };
    }
    const parsed = parseJson(row.value, {});
    return {
      locked: Boolean(parsed.locked),
      reason: typeof parsed.reason === 'string' ? parsed.reason : '',
      lockedAt: parsed.lockedAt || null,
      lockedBy: parsed.lockedBy || null,
    };
  }

  serializePublicSiteLock(lock = this.getSiteLock()) {
    return {
      locked: lock.locked,
      reason: lock.reason,
      lockedAt: lock.lockedAt,
    };
  }

  getLockedErrorMessage(lock = this.getSiteLock()) {
    return lock.reason
      ? `Chat is locked by an administrator: ${lock.reason}`
      : 'Chat is currently locked by an administrator.';
  }

  applySiteLock(nextLocked, rawReason, adminUsername) {
    const prev = this.getSiteLock();
    const cleanReason = cleanSingleLine(rawReason, 160);
    const next = nextLocked
      ? {
          locked: true,
          reason: cleanReason,
          lockedAt: prev.locked ? prev.lockedAt : Date.now(),
          lockedBy: prev.locked ? prev.lockedBy : adminUsername,
        }
      : {
          locked: false,
          reason: '',
          lockedAt: null,
          lockedBy: null,
        };

    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES ('site_lock', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify(next)
    );

    if (next.locked) {
      // Clear typing and disconnect voice for all connected sockets immediately
      const affectedRooms = new Set();
      for (const ws of this.ctx.getWebSockets()) {
        const s = this.getSession(ws);
        if (!s || !s.roomId) continue;
        let dirty = false;
        if (s.isTyping) {
          s.isTyping = false;
          dirty = true;
          affectedRooms.add(s.roomId);
        }
        if (s.inVoice) {
          s.inVoice = false;
          s.muted = false;
          dirty = true;
          this.emitToRoom(s.roomId, 'voice:user-left', { socketId: s.socketId });
        }
        if (dirty) this.saveSession(ws, s);
      }
      for (const roomId of affectedRooms) {
        this.emitToRoom(roomId, 'room:typing', { typingUsers: [] });
      }
      if (!prev.locked) {
        const notice = next.reason
          ? `Chat locked by administrator: ${next.reason}`
          : 'Chat has been locked by an administrator.';
        for (const r of this.getAllRoomRows()) {
          this.addSystemMessage(r.id, notice);
        }
      }
    } else if (prev.locked) {
      for (const r of this.getAllRoomRows()) {
        this.addSystemMessage(r.id, 'Chat has been unlocked by an administrator.');
      }
    }

    this.broadcastAll('site:lock-changed', this.serializePublicSiteLock(next));
    this.broadcastLobby();
    return next;
  }

  // ---------- Helpers: WebSocket sessions ----------

  getSession(ws) {
    try {
      return ws.deserializeAttachment();
    } catch {
      return null;
    }
  }

  saveSession(ws, session) {
    try {
      ws.serializeAttachment(session);
    } catch {
      // Socket may be closing
    }
  }

  sendEvent(ws, event, data) {
    try {
      ws.send(JSON.stringify({ type: 'event', event, data }));
    } catch {
      // Ignore closed socket errors
    }
  }

  sendAck(ws, ackId, data) {
    if (ackId === undefined || ackId === null) return;
    try {
      ws.send(JSON.stringify({ type: 'ack', ackId, data }));
    } catch {
      // Ignore closed socket errors
    }
  }

  broadcastAll(event, data, excludeSocketId = null) {
    const payload = JSON.stringify({ type: 'event', event, data });
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeSocketId) {
        const s = this.getSession(ws);
        if (s?.socketId === excludeSocketId) continue;
      }
      try {
        ws.send(payload);
      } catch {
        // Ignore
      }
    }
  }

  emitToRoom(roomId, event, data, excludeSocketId = null) {
    const payload = JSON.stringify({ type: 'event', event, data });
    for (const ws of this.ctx.getWebSockets()) {
      const s = this.getSession(ws);
      if (!s || s.roomId !== roomId) continue;
      if (excludeSocketId && s.socketId === excludeSocketId) continue;
      try {
        ws.send(payload);
      } catch {
        // Ignore
      }
    }
  }

  emitToSocketId(targetSocketId, event, data) {
    const sockets = this.ctx.getWebSockets(targetSocketId);
    for (const ws of sockets) {
      this.sendEvent(ws, event, data);
    }
  }

  getSocketById(socketId) {
    return this.ctx.getWebSockets(socketId)[0] || null;
  }

  getRoomMemberSessions(roomId, excludeSocketId = null) {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const s = this.getSession(ws);
      if (!s || s.roomId !== roomId) continue;
      if (excludeSocketId && s.socketId === excludeSocketId) continue;
      out.push({ ws, session: s });
    }
    return out;
  }

  getUniqueOnlineCount(excludeSocketId = null) {
    const seen = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const s = this.getSession(ws);
      if (!s) continue;
      if (excludeSocketId && s.socketId === excludeSocketId) continue;
      seen.add(s.clientId || s.socketId);
    }
    return seen.size;
  }

  // ---------- Helpers: Rooms & Messages (SQLite) ----------

  getAllRoomRows() {
    return this.sql.exec('SELECT * FROM rooms').toArray();
  }

  getRoomRow(roomId) {
    return this.sql.exec('SELECT * FROM rooms WHERE id = ?', roomId).toArray()[0] || null;
  }

  serializeMember(session, hostClientId) {
    return {
      socketId: session.socketId,
      clientId: session.clientId,
      name: session.name,
      color: session.color,
      isHost: session.clientId === hostClientId,
      inVoice: Boolean(session.inVoice),
      muted: Boolean(session.muted),
      joinedAt: session.joinedAt || Date.now(),
    };
  }

  serializeRoomSummary(roomRow, memberSessions = null) {
    const members = memberSessions
      ? memberSessions.map((m) => m.session)
      : this.getRoomMemberSessions(roomRow.id).map((m) => m.session);
    const voiceCount = members.filter((m) => m.inVoice).length;
    return {
      id: roomRow.id,
      title: roomRow.title,
      topic: roomRow.topic,
      category: roomRow.category,
      hostName: roomRow.host_name,
      hostColor: roomRow.host_color,
      memberCount: members.length,
      maxUsers: roomRow.max_users,
      isLocked: Boolean(roomRow.passcode_hash),
      voiceCount,
      createdAt: roomRow.created_at,
      lastActivityAt: roomRow.last_activity_at,
      previewMembers: members.slice(0, 4).map((m) => ({
        name: m.name,
        color: m.color,
      })),
    };
  }

  getLobbySnapshot(excludeSocketId = null) {
    const roomRows = this.getAllRoomRows();
    const membersByRoom = new Map();
    const onlineSet = new Set();

    for (const ws of this.ctx.getWebSockets()) {
      const s = this.getSession(ws);
      if (!s) continue;
      if (excludeSocketId && s.socketId === excludeSocketId) continue;
      onlineSet.add(s.clientId || s.socketId);
      if (s.roomId) {
        let list = membersByRoom.get(s.roomId);
        if (!list) {
          list = [];
          membersByRoom.set(s.roomId, list);
        }
        list.push({ ws, session: s });
      }
    }

    const list = roomRows
      .map((r) => this.serializeRoomSummary(r, membersByRoom.get(r.id) || []))
      .sort((a, b) => {
        if (b.memberCount !== a.memberCount) return b.memberCount - a.memberCount;
        return b.createdAt - a.createdAt;
      });

    return {
      rooms: list,
      onlineUsers: onlineSet.size,
      siteLock: this.serializePublicSiteLock(),
    };
  }

  broadcastLobby(excludeSocketId = null) {
    this.broadcastAll('lobby:update', this.getLobbySnapshot(excludeSocketId), excludeSocketId);
  }

  getRoomTypingList(roomId, excludeSocketId = null) {
    return this.getRoomMemberSessions(roomId, excludeSocketId)
      .filter((m) => m.session.isTyping)
      .map((m) => ({ socketId: m.session.socketId, name: m.session.name }));
  }

  serializeMessageRow(row) {
    if (row.type === 'system') {
      return {
        id: row.id,
        type: 'system',
        text: row.text,
        createdAt: row.created_at,
      };
    }
    return {
      id: row.id,
      type: 'chat',
      senderClientId: row.sender_client_id,
      senderSocketId: row.sender_socket_id,
      senderName: row.sender_name,
      senderColor: row.sender_color,
      senderIsHost: Boolean(row.sender_is_host),
      text: row.text,
      createdAt: row.created_at,
      reactions: parseJson(row.reactions, {}),
    };
  }

  getRoomMessages(roomId) {
    const rows = this.sql
      .exec('SELECT * FROM messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC', roomId)
      .toArray();
    return rows.map((r) => this.serializeMessageRow(r));
  }

  insertMessage(roomId, msg) {
    const now = msg.createdAt || Date.now();
    this.sql.exec(
      `INSERT INTO messages (id, room_id, type, sender_client_id, sender_socket_id, sender_name, sender_color, sender_is_host, text, reactions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      msg.id,
      roomId,
      msg.type,
      msg.senderClientId || null,
      msg.senderSocketId || null,
      msg.senderName || null,
      msg.senderColor || null,
      msg.senderIsHost ? 1 : 0,
      msg.text,
      JSON.stringify(msg.reactions || {}),
      now
    );
    this.sql.exec('UPDATE rooms SET last_activity_at = ? WHERE id = ?', now, roomId);

    // Keep newest MAX_MESSAGES_PER_ROOM messages per room
    const countRow = this.sql
      .exec('SELECT COUNT(*) AS cnt FROM messages WHERE room_id = ?', roomId)
      .toArray()[0];
    if (countRow && countRow.cnt > MAX_MESSAGES_PER_ROOM) {
      const overflow = countRow.cnt - MAX_MESSAGES_PER_ROOM;
      this.sql.exec(
        'DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?)',
        roomId,
        overflow
      );
    }
  }

  addSystemMessage(roomId, text) {
    const msg = {
      id: crypto.randomUUID(),
      type: 'system',
      text,
      createdAt: Date.now(),
    };
    this.insertMessage(roomId, msg);
    this.emitToRoom(roomId, 'room:message', { message: msg });
    return msg;
  }

  addParticipantHistory(roomRow, name) {
    const list = parseJson(roomRow.participant_history, []);
    if (!list.includes(name)) {
      list.push(name);
      this.sql.exec(
        'UPDATE rooms SET participant_history = ? WHERE id = ?',
        JSON.stringify(list),
        roomRow.id
      );
    }
  }

  archiveAndDeleteRoom(roomRow, endedReason) {
    if (!roomRow) return;
    const msgRows = this.sql
      .exec('SELECT * FROM messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC', roomRow.id)
      .toArray();

    const archiveMessages = msgRows.map((row) => {
      if (row.type === 'system') {
        return {
          id: row.id,
          type: 'system',
          text: row.text,
          createdAt: row.created_at,
        };
      }
      const rxMap = parseJson(row.reactions, {});
      const rxCounts = {};
      for (const [emoji, list] of Object.entries(rxMap)) {
        if (Array.isArray(list) && list.length > 0) rxCounts[emoji] = list.length;
      }
      return {
        id: row.id,
        type: 'chat',
        senderName: row.sender_name,
        senderColor: row.sender_color,
        senderIsHost: Boolean(row.sender_is_host),
        text: row.text,
        createdAt: row.created_at,
        reactions: rxCounts,
      };
    });

    const chatCount = archiveMessages.filter((m) => m.type === 'chat').length;
    const participants = parseJson(roomRow.participant_history, []);
    if (roomRow.host_name && !participants.includes(roomRow.host_name)) {
      participants.unshift(roomRow.host_name);
    }

    this.sql.exec(
      `INSERT INTO archived_rooms (
        archive_id, room_id, title, topic, category, host_name, max_users,
        was_passcode_protected, created_at, ended_at, ended_reason,
        chat_message_count, total_message_count, participants, messages
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      roomRow.id,
      roomRow.title,
      roomRow.topic,
      roomRow.category,
      roomRow.host_name,
      roomRow.max_users,
      roomRow.passcode_hash ? 1 : 0,
      roomRow.created_at,
      Date.now(),
      cleanSingleLine(endedReason, 80) || 'Room ended',
      chatCount,
      archiveMessages.length,
      JSON.stringify(participants),
      JSON.stringify(archiveMessages)
    );

    // Trim oldest archives beyond MAX_ARCHIVED_ROOMS
    this.sql.exec(
      `DELETE FROM archived_rooms WHERE archive_id IN (
        SELECT archive_id FROM archived_rooms ORDER BY ended_at DESC LIMIT -1 OFFSET ?
      )`,
      MAX_ARCHIVED_ROOMS
    );

    this.sql.exec('DELETE FROM messages WHERE room_id = ?', roomRow.id);
    this.sql.exec('DELETE FROM rooms WHERE id = ?', roomRow.id);
  }

  async scheduleNextEmptyRoomAlarm() {
    const row = this.sql
      .exec('SELECT MIN(empty_since) AS earliest FROM rooms WHERE empty_since IS NOT NULL')
      .toArray()[0];
    if (row && row.earliest) {
      const target = row.earliest + EMPTY_ROOM_GRACE_MS;
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 250, target));
    }
  }

  async alarm() {
    const now = Date.now();
    const emptyRows = this.sql
      .exec('SELECT * FROM rooms WHERE empty_since IS NOT NULL')
      .toArray();

    let deletedAny = false;
    for (const roomRow of emptyRows) {
      const members = this.getRoomMemberSessions(roomRow.id);
      if (members.length > 0) {
        this.sql.exec('UPDATE rooms SET empty_since = NULL WHERE id = ?', roomRow.id);
        continue;
      }
      if (now - roomRow.empty_since >= EMPTY_ROOM_GRACE_MS - 400) {
        this.archiveAndDeleteRoom(roomRow, 'Room became empty');
        deletedAny = true;
      }
    }

    if (deletedAny) this.broadcastLobby();
    await this.scheduleNextEmptyRoomAlarm();
  }

  async removeUserFromCurrentRoom(ws, session, { reason = 'left', silent = false } = {}) {
    if (!session || !session.roomId) return;
    const oldRoomId = session.roomId;
    const roomRow = this.getRoomRow(oldRoomId);
    const wasInVoice = Boolean(session.inVoice);
    const wasHost = roomRow && roomRow.host_client_id === session.clientId;

    session.roomId = null;
    session.inVoice = false;
    session.muted = false;
    session.isTyping = false;
    this.saveSession(ws, session);

    if (!roomRow) return;

    if (wasInVoice) {
      this.emitToRoom(oldRoomId, 'voice:user-left', { socketId: session.socketId }, session.socketId);
    }

    const remaining = this.getRoomMemberSessions(oldRoomId, session.socketId);
    let newHostSocketId = null;
    let newHostName = null;

    if (remaining.length === 0) {
      this.sql.exec('UPDATE rooms SET empty_since = ? WHERE id = ?', Date.now(), oldRoomId);
      await this.scheduleNextEmptyRoomAlarm();
    } else if (wasHost && reason !== 'replaced') {
      remaining.sort((a, b) => (a.session.joinedAt || 0) - (b.session.joinedAt || 0));
      const nextHost = remaining[0].session;
      this.sql.exec(
        'UPDATE rooms SET host_client_id = ?, host_name = ?, host_color = ? WHERE id = ?',
        nextHost.clientId,
        nextHost.name,
        nextHost.color,
        oldRoomId
      );
      newHostSocketId = nextHost.socketId;
      newHostName = nextHost.name;
    }

    if (!silent) {
      this.emitToRoom(
        oldRoomId,
        'room:member-left',
        {
          socketId: session.socketId,
          clientId: session.clientId,
          name: session.name,
          newHostSocketId,
          newHostName,
        },
        session.socketId
      );
      this.emitToRoom(
        oldRoomId,
        'room:typing',
        { typingUsers: this.getRoomTypingList(oldRoomId, session.socketId) },
        session.socketId
      );

      if (reason === 'kicked') {
        this.addSystemMessage(oldRoomId, `${session.name} was removed by the host`);
      } else if (reason !== 'replaced') {
        this.addSystemMessage(oldRoomId, `${session.name} left the room`);
      }
      if (newHostName) {
        this.addSystemMessage(oldRoomId, `${newHostName} is now the host`);
      }
    }

    this.broadcastLobby(reason === 'disconnect' ? session.socketId : null);
  }

  async enterRoom(ws, session, roomRow, { announce = true } = {}) {
    if (session.roomId && session.roomId !== roomRow.id) {
      await this.removeUserFromCurrentRoom(ws, session, { reason: 'left' });
    }

    // Clear empty grace timer if room was waiting to expire
    if (roomRow.empty_since) {
      this.sql.exec('UPDATE rooms SET empty_since = NULL WHERE id = ?', roomRow.id);
    }

    // Replace stale tab/socket with same clientId inside this room
    let replacedSameClient = false;
    for (const { ws: otherWs, session: other } of this.getRoomMemberSessions(roomRow.id)) {
      if (other.clientId === session.clientId && other.socketId !== session.socketId) {
        replacedSameClient = true;
        if (other.inVoice) {
          this.emitToRoom(roomRow.id, 'voice:user-left', { socketId: other.socketId });
        }
        other.roomId = null;
        other.inVoice = false;
        other.muted = false;
        other.isTyping = false;
        this.saveSession(otherWs, other);
        this.sendEvent(otherWs, 'room:closed', {
          roomId: roomRow.id,
          reason: 'Opened in another tab or refreshed.',
        });
      }
    }

    const activeOthers = this.getRoomMemberSessions(roomRow.id, session.socketId);
    let hostClientId = roomRow.host_client_id;
    if (activeOthers.length === 0 && hostClientId !== session.clientId) {
      hostClientId = session.clientId;
      this.sql.exec(
        'UPDATE rooms SET host_client_id = ?, host_name = ?, host_color = ? WHERE id = ?',
        session.clientId,
        session.name,
        session.color,
        roomRow.id
      );
      roomRow.host_client_id = session.clientId;
      roomRow.host_name = session.name;
      roomRow.host_color = session.color;
    }

    session.roomId = roomRow.id;
    session.inVoice = false;
    session.muted = false;
    session.isTyping = false;
    session.joinedAt = Date.now();
    this.saveSession(ws, session);
    this.addParticipantHistory(roomRow, session.name);

    const refreshedRow = this.getRoomRow(roomRow.id);
    const allMembers = this.getRoomMemberSessions(roomRow.id)
      .map((m) => this.serializeMember(m.session, refreshedRow.host_client_id))
      .sort((a, b) => a.joinedAt - b.joinedAt);

    const voicePeers = allMembers.filter((m) => m.inVoice);

    this.sendEvent(ws, 'room:state', {
      room: this.serializeRoomSummary(refreshedRow),
      messages: this.getRoomMessages(roomRow.id),
      members: allMembers,
      voicePeers,
      typingUsers: this.getRoomTypingList(roomRow.id),
      selfSocketId: session.socketId,
      siteLock: this.serializePublicSiteLock(),
    });

    const selfMember = this.serializeMember(session, refreshedRow.host_client_id);
    this.emitToRoom(roomRow.id, 'room:member-joined', { member: selfMember }, session.socketId);
    if (!replacedSameClient && announce) {
      this.addSystemMessage(roomRow.id, `${session.name} joined the room`);
    }

    this.broadcastLobby();
  }

  forceCloseRoom(roomId, userNotice, archiveReason) {
    const roomRow = this.getRoomRow(roomId);
    if (!roomRow) return false;
    const memberEntries = this.getRoomMemberSessions(roomId);
    this.archiveAndDeleteRoom(roomRow, archiveReason || userNotice || 'Room closed');

    for (const { ws, session } of memberEntries) {
      session.roomId = null;
      session.inVoice = false;
      session.muted = false;
      session.isTyping = false;
      this.saveSession(ws, session);
      this.sendEvent(ws, 'room:closed', { roomId, reason: userNotice });
    }

    this.broadcastLobby();
    return true;
  }

  // ---------- HTTP / WebSocket Router ----------

  async fetch(request) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const socketId = crypto.randomUUID();
      const session = {
        socketId,
        clientId: crypto.randomUUID(),
        name: 'Student',
        color: randomColor(),
        roomId: null,
        inVoice: false,
        muted: false,
        isTyping: false,
        joinedAt: 0,
      };

      this.ctx.acceptWebSocket(server, [socketId]);
      server.serializeAttachment(session);

      this.sendEvent(server, 'identity:ready', {
        clientId: session.clientId,
        name: session.name,
        color: session.color,
        socketId,
        siteLock: this.serializePublicSiteLock(),
      });
      this.broadcastLobby();

      return new Response(null, { status: 101, webSocket: client });
    }

    // Public REST endpoints
    if (pathname === '/api/health' && request.method === 'GET') {
      const roomCount = this.sql.exec('SELECT COUNT(*) AS cnt FROM rooms').toArray()[0]?.cnt || 0;
      return jsonResponse({
        ok: true,
        rooms: roomCount,
        onlineUsers: this.getUniqueOnlineCount(),
        siteLocked: this.getSiteLock().locked,
      });
    }

    if (pathname === '/api/rooms' && request.method === 'GET') {
      return jsonResponse(this.getLobbySnapshot());
    }

    const publicRoomMatch = pathname.match(/^\/api\/rooms\/([a-z0-9]+)$/i);
    if (publicRoomMatch && request.method === 'GET') {
      const roomRow = this.getRoomRow(publicRoomMatch[1].toLowerCase());
      if (!roomRow) return jsonResponse({ error: 'Room not found' }, 404);
      return jsonResponse({ room: this.serializeRoomSummary(roomRow) });
    }

    // Admin REST endpoints
    if (pathname === '/api/admin/me' && request.method === 'GET') {
      const session = await this.getAdminSession(request);
      if (!session) return jsonResponse({ authenticated: false });
      return jsonResponse({ authenticated: true, username: session.username });
    }

    if (pathname === '/api/admin/login' && request.method === 'POST') {
      if (!checkSameOrigin(request)) {
        return jsonResponse({ ok: false, error: 'Cross-origin request denied.' }, 403);
      }
      if (!this.isAdminConfigured()) {
        return jsonResponse(
          { ok: false, error: 'Admin password is not configured on this server yet.' },
          503
        );
      }
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!this.checkAdminLoginLimit(ip)) {
        return jsonResponse(
          { ok: false, error: 'Too many failed attempts. Try again in 15 minutes.' },
          429
        );
      }

      const body = await request.json().catch(() => ({}));
      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      const password = typeof body?.password === 'string' ? body.password : '';

      const userOk = safeEqualString(username, this.getAdminUsername());
      const passOk = await this.verifyAdminPassword(password);
      if (!userOk || !passOk) {
        this.recordAdminLoginFailure(ip);
        return jsonResponse({ ok: false, error: 'Invalid username or password.' }, 401);
      }

      this.sql.exec('DELETE FROM admin_login_attempts WHERE ip = ?', ip);
      const token = randomToken(32);
      const tokenHash = await sha256Hex(token);
      const now = Date.now();
      this.sql.exec(
        'INSERT INTO admin_sessions (token_hash, username, created_at, expires_at) VALUES (?, ?, ?, ?)',
        tokenHash,
        this.getAdminUsername(),
        now,
        now + ADMIN_SESSION_TTL_MS
      );

      return jsonResponse(
        { ok: true, username: this.getAdminUsername() },
        200,
        { 'Set-Cookie': makeCookieHeader(request, token, Math.floor(ADMIN_SESSION_TTL_MS / 1000)) }
      );
    }

    if (pathname === '/api/admin/logout' && request.method === 'POST') {
      if (!checkSameOrigin(request)) {
        return jsonResponse({ ok: false, error: 'Cross-origin request denied.' }, 403);
      }
      const session = await this.getAdminSession(request);
      if (session) {
        this.sql.exec('DELETE FROM admin_sessions WHERE token_hash = ?', session.tokenHash);
      }
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': makeCookieHeader(request, '', 0),
      });
    }

    // All remaining /api/admin/* endpoints require auth
    if (pathname.startsWith('/api/admin/')) {
      const admin = await this.getAdminSession(request);
      if (!admin) {
        return jsonResponse({ ok: false, error: 'Admin authentication required.' }, 401);
      }
      if (request.method !== 'GET' && request.method !== 'HEAD' && !checkSameOrigin(request)) {
        return jsonResponse({ ok: false, error: 'Cross-origin request denied.' }, 403);
      }

      if (pathname === '/api/admin/overview' && request.method === 'GET') {
        const snapshot = this.getLobbySnapshot();
        const voiceUsers = snapshot.rooms.reduce((acc, r) => acc + (r.voiceCount || 0), 0);
        const archivedCount =
          this.sql.exec('SELECT COUNT(*) AS cnt FROM archived_rooms').toArray()[0]?.cnt || 0;
        return jsonResponse({
          ok: true,
          username: admin.username,
          siteLock: this.getSiteLock(),
          stats: {
            onlineUsers: snapshot.onlineUsers,
            roomCount: snapshot.rooms.length,
            voiceUsers,
            archivedRoomCount: archivedCount,
          },
          rooms: snapshot.rooms,
        });
      }

      if (pathname === '/api/admin/lock' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (typeof body?.locked !== 'boolean') {
          return jsonResponse({ ok: false, error: 'Expected boolean "locked" field.' }, 400);
        }
        const updated = this.applySiteLock(
          body.locked,
          typeof body.reason === 'string' ? body.reason : '',
          admin.username
        );
        return jsonResponse({ ok: true, siteLock: updated });
      }

      const closeRoomMatch = pathname.match(/^\/api\/admin\/rooms\/([a-z0-9]+)$/i);
      if (closeRoomMatch && request.method === 'DELETE') {
        const closed = this.forceCloseRoom(
          closeRoomMatch[1].toLowerCase(),
          'This room was closed by an administrator.',
          `Closed by admin (${admin.username})`
        );
        if (!closed) return jsonResponse({ ok: false, error: 'Room not found.' }, 404);
        return jsonResponse({ ok: true });
      }

      if (pathname === '/api/admin/history' && request.method === 'GET') {
        const rows = this.sql
          .exec(
            `SELECT archive_id, room_id, title, topic, category, host_name, max_users,
                    was_passcode_protected, created_at, ended_at, ended_reason,
                    chat_message_count, total_message_count, participants
             FROM archived_rooms ORDER BY ended_at DESC`
          )
          .toArray();
        return jsonResponse({
          ok: true,
          archives: rows.map((r) => ({
            archiveId: r.archive_id,
            roomId: r.room_id,
            title: r.title,
            topic: r.topic,
            category: r.category,
            hostName: r.host_name,
            maxUsers: r.max_users,
            wasPasscodeProtected: Boolean(r.was_passcode_protected),
            createdAt: r.created_at,
            endedAt: r.ended_at,
            endedReason: r.ended_reason,
            chatMessageCount: r.chat_message_count,
            totalMessageCount: r.total_message_count,
            participants: parseJson(r.participants, []),
          })),
        });
      }

      if (pathname === '/api/admin/history' && request.method === 'DELETE') {
        this.sql.exec('DELETE FROM archived_rooms');
        return jsonResponse({ ok: true });
      }

      const histItemMatch = pathname.match(/^\/api\/admin\/history\/([^/]+)$/);
      if (histItemMatch) {
        const archiveId = decodeURIComponent(histItemMatch[1]);
        if (request.method === 'GET') {
          const r = this.sql
            .exec('SELECT * FROM archived_rooms WHERE archive_id = ?', archiveId)
            .toArray()[0];
          if (!r) return jsonResponse({ ok: false, error: 'Saved chat history not found.' }, 404);
          return jsonResponse({
            ok: true,
            archive: {
              archiveId: r.archive_id,
              roomId: r.room_id,
              title: r.title,
              topic: r.topic,
              category: r.category,
              hostName: r.host_name,
              maxUsers: r.max_users,
              wasPasscodeProtected: Boolean(r.was_passcode_protected),
              createdAt: r.created_at,
              endedAt: r.ended_at,
              endedReason: r.ended_reason,
              chatMessageCount: r.chat_message_count,
              totalMessageCount: r.total_message_count,
              participants: parseJson(r.participants, []),
              messages: parseJson(r.messages, []),
            },
          });
        }
        if (request.method === 'DELETE') {
          const exists = this.sql
            .exec('SELECT archive_id FROM archived_rooms WHERE archive_id = ?', archiveId)
            .toArray()[0];
          if (!exists) return jsonResponse({ ok: false, error: 'Saved chat history not found.' }, 404);
          this.sql.exec('DELETE FROM archived_rooms WHERE archive_id = ?', archiveId);
          return jsonResponse({ ok: true });
        }
      }
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }

  // ---------- WebSocket Event Handlers ----------

  async webSocketMessage(ws, rawMessage) {
    if (typeof rawMessage !== 'string') return;
    if (rawMessage.length > 100000) return;
    if (rawMessage === 'ping') {
      ws.send('pong');
      return;
    }

    const packet = parseJson(rawMessage, null);
    if (!packet || typeof packet.event !== 'string') return;
    const { event, payload = {}, ackId } = packet;
    const session = this.getSession(ws);
    if (!session) return;

    const reply = (data) => this.sendAck(ws, ackId, data);

    switch (event) {
      case 'identity:set': {
        const clientId = cleanSingleLine(payload.clientId, 64);
        if (clientId && /^[a-zA-Z0-9_-]{8,64}$/.test(clientId)) {
          session.clientId = clientId;
        }
        const nextName = cleanSingleLine(payload.name, 24);
        const previousName = session.name;
        if (nextName.length >= 1) session.name = nextName;
        if (typeof payload.color === 'string' && ALLOWED_COLORS.includes(payload.color)) {
          session.color = payload.color;
        }
        this.saveSession(ws, session);

        if (session.roomId) {
          const roomRow = this.getRoomRow(session.roomId);
          if (roomRow) {
            this.addParticipantHistory(roomRow, session.name);
            if (roomRow.host_client_id === session.clientId) {
              this.sql.exec(
                'UPDATE rooms SET host_name = ?, host_color = ? WHERE id = ?',
                session.name,
                session.color,
                roomRow.id
              );
            }
            this.emitToRoom(roomRow.id, 'room:member-updated', {
              socketId: session.socketId,
              name: session.name,
              color: session.color,
              inVoice: Boolean(session.inVoice),
              muted: Boolean(session.muted),
            });
            if (previousName !== session.name) {
              this.addSystemMessage(roomRow.id, `${previousName} is now known as ${session.name}`);
            }
          }
        }
        this.broadcastLobby();
        return reply({
          ok: true,
          identity: {
            clientId: session.clientId,
            name: session.name,
            color: session.color,
            socketId: session.socketId,
          },
        });
      }

      case 'room:create': {
        const lock = this.getSiteLock();
        if (lock.locked) {
          return reply({ ok: false, code: 'SITE_LOCKED', error: this.getLockedErrorMessage(lock) });
        }
        if (!this.checkRateLimit(session.socketId, 'room', 4, 60000)) {
          return reply({ ok: false, error: 'You are creating rooms too fast. Wait a moment.' });
        }
        const roomCount = this.sql.exec('SELECT COUNT(*) AS cnt FROM rooms').toArray()[0]?.cnt || 0;
        if (roomCount >= MAX_ROOMS) {
          return reply({ ok: false, error: 'Lobby is at full capacity right now.' });
        }
        const title = cleanSingleLine(payload.title, 48);
        if (title.length < 2) {
          return reply({ ok: false, error: 'Room title must be at least 2 characters.' });
        }
        const topic = cleanSingleLine(payload.topic, 120);
        const category = ALLOWED_CATEGORIES.includes(payload.category) ? payload.category : 'General';
        const rawMax = Number(payload.maxUsers);
        const maxUsers = Number.isFinite(rawMax)
          ? Math.max(MIN_ROOM_CAPACITY, Math.min(MAX_ROOM_CAPACITY, Math.round(rawMax)))
          : DEFAULT_ROOM_CAPACITY;
        const rawPasscode = cleanSingleLine(payload.passcode, 32);
        const passcodeHash = rawPasscode ? await hashSecret(rawPasscode) : null;

        let roomId = generateRoomId();
        while (this.getRoomRow(roomId)) roomId = generateRoomId();

        const now = Date.now();
        this.sql.exec(
          `INSERT INTO rooms (id, title, topic, category, max_users, passcode_hash, host_client_id, host_name, host_color, participant_history, created_at, last_activity_at, empty_since)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          roomId,
          title,
          topic,
          category,
          maxUsers,
          passcodeHash,
          session.clientId,
          session.name,
          session.color,
          JSON.stringify([session.name]),
          now,
          now
        );

        const roomRow = this.getRoomRow(roomId);
        this.addSystemMessage(roomId, `${session.name} opened this room`);
        await this.enterRoom(ws, session, roomRow, { announce: false });
        return reply({ ok: true, room: this.serializeRoomSummary(this.getRoomRow(roomId)) });
      }

      case 'room:join': {
        const roomId = cleanSingleLine(payload.roomId, 16).toLowerCase();
        const roomRow = this.getRoomRow(roomId);
        if (!roomRow) {
          return reply({ ok: false, code: 'NOT_FOUND', error: 'That room does not exist or has closed.' });
        }
        const currentMembers = this.getRoomMemberSessions(roomId);
        const alreadyMemberByClient = currentMembers.some((m) => m.session.clientId === session.clientId);

        if (!alreadyMemberByClient && currentMembers.length >= roomRow.max_users) {
          return reply({ ok: false, code: 'FULL', error: 'This room is currently full.' });
        }
        if (roomRow.passcode_hash && !alreadyMemberByClient) {
          const passcode = typeof payload.passcode === 'string' ? payload.passcode.trim() : '';
          if (!passcode) {
            return reply({
              ok: false,
              code: 'PASSCODE_REQUIRED',
              error: 'Enter the room passcode to join.',
              roomTitle: roomRow.title,
            });
          }
          const ok = await verifySecret(passcode, roomRow.passcode_hash);
          if (!ok) {
            return reply({
              ok: false,
              code: 'INVALID_PASSCODE',
              error: 'Incorrect passcode. Please try again.',
              roomTitle: roomRow.title,
            });
          }
        }
        await this.enterRoom(ws, session, roomRow, { announce: true });
        return reply({ ok: true, room: this.serializeRoomSummary(this.getRoomRow(roomId)) });
      }

      case 'room:leave': {
        await this.removeUserFromCurrentRoom(ws, session, { reason: 'left' });
        return reply({ ok: true });
      }

      case 'room:close': {
        if (!session.roomId) return reply({ ok: false, error: 'Not in a room.' });
        const roomRow = this.getRoomRow(session.roomId);
        if (!roomRow) return reply({ ok: false, error: 'Room not found.' });
        if (roomRow.host_client_id !== session.clientId) {
          return reply({ ok: false, error: 'Only the host can close this room.' });
        }
        this.forceCloseRoom(
          roomRow.id,
          `${session.name} closed this room.`,
          `Closed by host (${session.name})`
        );
        return reply({ ok: true });
      }

      case 'room:kick': {
        if (!session.roomId) return reply({ ok: false, error: 'Not in a room.' });
        const roomRow = this.getRoomRow(session.roomId);
        if (!roomRow || roomRow.host_client_id !== session.clientId) {
          return reply({ ok: false, error: 'Only the host can remove members.' });
        }
        const targetId = typeof payload.targetSocketId === 'string' ? payload.targetSocketId : '';
        if (!targetId || targetId === session.socketId) {
          return reply({ ok: false, error: 'Member not found.' });
        }
        const targetWs = this.getSocketById(targetId);
        const targetSession = targetWs ? this.getSession(targetWs) : null;
        if (!targetWs || !targetSession || targetSession.roomId !== roomRow.id) {
          return reply({ ok: false, error: 'Member not found.' });
        }
        this.sendEvent(targetWs, 'room:kicked', {
          roomId: roomRow.id,
          reason: 'You were removed from the room by the host.',
        });
        await this.removeUserFromCurrentRoom(targetWs, targetSession, { reason: 'kicked' });
        return reply({ ok: true });
      }

      case 'chat:message': {
        if (!session.roomId) return reply({ ok: false, error: 'Join a room first.' });
        const lock = this.getSiteLock();
        if (lock.locked) {
          return reply({ ok: false, code: 'SITE_LOCKED', error: this.getLockedErrorMessage(lock) });
        }
        const roomRow = this.getRoomRow(session.roomId);
        if (!roomRow) return reply({ ok: false, error: 'Room unavailable.' });
        if (!this.checkRateLimit(session.socketId, 'msg', 8, 4000)) {
          return reply({ ok: false, error: 'Slow down a bit before sending another message.' });
        }
        const text = cleanText(payload.text, 1000);
        if (!text) return reply({ ok: false, error: 'Message cannot be empty.' });

        const msg = {
          id: crypto.randomUUID(),
          type: 'chat',
          senderClientId: session.clientId,
          senderSocketId: session.socketId,
          senderName: session.name,
          senderColor: session.color,
          senderIsHost: roomRow.host_client_id === session.clientId,
          text,
          createdAt: Date.now(),
          reactions: {},
        };

        this.insertMessage(roomRow.id, msg);
        if (session.isTyping) {
          session.isTyping = false;
          this.saveSession(ws, session);
        }
        this.emitToRoom(roomRow.id, 'room:typing', { typingUsers: this.getRoomTypingList(roomRow.id) });
        this.emitToRoom(roomRow.id, 'room:message', { message: msg });
        return reply({ ok: true, id: msg.id });
      }

      case 'chat:typing': {
        if (this.getSiteLock().locked || !session.roomId) return;
        const isTyping = Boolean(payload.isTyping);
        if (isTyping && !this.checkRateLimit(session.socketId, 'typing', 15, 5000)) return;
        if (Boolean(session.isTyping) === isTyping) return;
        session.isTyping = isTyping;
        this.saveSession(ws, session);
        this.emitToRoom(
          session.roomId,
          'room:typing',
          { typingUsers: this.getRoomTypingList(session.roomId) },
          session.socketId
        );
        return;
      }

      case 'chat:react': {
        const lock = this.getSiteLock();
        if (lock.locked) {
          return reply({ ok: false, code: 'SITE_LOCKED', error: this.getLockedErrorMessage(lock) });
        }
        if (!session.roomId) return reply({ ok: false });
        if (!this.checkRateLimit(session.socketId, 'react', 15, 5000)) return reply({ ok: false });

        const emoji = typeof payload.emoji === 'string' ? payload.emoji : '';
        const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
        if (!ALLOWED_REACTIONS.has(emoji) || !messageId) return reply({ ok: false });

        const row = this.sql
          .exec("SELECT id, reactions FROM messages WHERE id = ? AND room_id = ? AND type = 'chat'", messageId, session.roomId)
          .toArray()[0];
        if (!row) return reply({ ok: false });

        const reactions = parseJson(row.reactions, {});
        const list = Array.isArray(reactions[emoji]) ? reactions[emoji] : [];
        const idx = list.indexOf(session.clientId);
        if (idx >= 0) {
          list.splice(idx, 1);
          if (list.length === 0) delete reactions[emoji];
          else reactions[emoji] = list;
        } else {
          list.push(session.clientId);
          reactions[emoji] = list;
        }

        this.sql.exec('UPDATE messages SET reactions = ? WHERE id = ?', JSON.stringify(reactions), messageId);
        this.emitToRoom(session.roomId, 'room:message-reactions', { messageId, reactions });
        return reply({ ok: true });
      }

      case 'voice:join': {
        const lock = this.getSiteLock();
        if (lock.locked) {
          return reply({ ok: false, code: 'SITE_LOCKED', error: this.getLockedErrorMessage(lock) });
        }
        if (!session.roomId) return reply({ ok: false, error: 'Join a room first.' });
        const roomRow = this.getRoomRow(session.roomId);
        if (!roomRow) return reply({ ok: false, error: 'Room unavailable.' });

        const existingPeers = this.getRoomMemberSessions(roomRow.id, session.socketId)
          .filter((m) => m.session.inVoice)
          .map((m) => this.serializeMember(m.session, roomRow.host_client_id));

        if (!session.inVoice) {
          session.inVoice = true;
          session.muted = false;
          this.saveSession(ws, session);
          this.emitToRoom(roomRow.id, 'voice:user-joined', {
            peer: this.serializeMember(session, roomRow.host_client_id),
          });
          this.broadcastLobby();
        }
        return reply({ ok: true, peers: existingPeers });
      }

      case 'voice:leave': {
        if (!session.roomId || !session.inVoice) return;
        session.inVoice = false;
        session.muted = false;
        this.saveSession(ws, session);
        this.emitToRoom(session.roomId, 'voice:user-left', { socketId: session.socketId });
        this.broadcastLobby();
        return;
      }

      case 'voice:mute': {
        if (!session.roomId || !session.inVoice) return;
        session.muted = Boolean(payload.muted);
        this.saveSession(ws, session);
        this.emitToRoom(session.roomId, 'voice:user-muted', {
          socketId: session.socketId,
          muted: session.muted,
        });
        return;
      }

      case 'voice:signal': {
        if (this.getSiteLock().locked || !session.roomId || !session.inVoice) return;
        const targetId = typeof payload.targetSocketId === 'string' ? payload.targetSocketId : '';
        if (!targetId || !payload.signal || typeof payload.signal !== 'object') return;
        const targetWs = this.getSocketById(targetId);
        const targetSession = targetWs ? this.getSession(targetWs) : null;
        if (!targetWs || !targetSession || targetSession.roomId !== session.roomId || !targetSession.inVoice) {
          return;
        }
        this.sendEvent(targetWs, 'voice:signal', {
          fromSocketId: session.socketId,
          signal: payload.signal,
        });
        return;
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    const session = this.getSession(ws);
    if (session) {
      this.rateLimits.delete(session.socketId);
      await this.removeUserFromCurrentRoom(ws, session, { reason: 'disconnect' });
    }
    try {
      const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
      ws.close(safeCode, reason || 'closed');
    } catch {
      // Already closed
    }
  }

  async webSocketError(ws) {
    const session = this.getSession(ws);
    if (session) {
      this.rateLimits.delete(session.socketId);
      await this.removeUserFromCurrentRoom(ws, session, { reason: 'disconnect' });
    }
  }
}
