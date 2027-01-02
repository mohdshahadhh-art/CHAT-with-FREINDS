(() => {
  'use strict';

  const IDENTITY_KEY = 'kchat_identity_v1';
  const THEME_KEY = 'kchat_theme_v1';

  const AVATAR_COLORS = [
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

  const QUICK_REACTIONS = ['👍', '❤️', '😂', '🔥', '🎉', '😮'];

  const COMPOSER_EMOJIS = [
    '😀', '😄', '😂', '🤣', '😊', '😍',
    '🤩', '😎', '🤔', '😮', '😢', '🙏',
    '👍', '👎', '👏', '🙌', '🔥', '✨',
    '❤️', '💯', '🎉', '🚀', '👀', '☕',
    '🎮', '🎧', '💡', '✅', '👋', '🤝',
  ];

  const RANDOM_ADJECTIVES = [
    'Amber', 'Brisk', 'Calm', 'Clever', 'Cosmic', 'Crisp', 'Mellow',
    'Nimble', 'Sunny', 'Swift', 'Velvet', 'Quiet', 'Lucky', 'Bright',
    'Cedar', 'Silver', 'Harbor', 'Coral',
  ];

  const RANDOM_NOUNS = [
    'Otter', 'Falcon', 'Fox', 'Finch', 'Panda', 'Lynx', 'Robin',
    'Koala', 'Badger', 'Heron', 'Comet', 'Breeze', 'Sparrow',
    'Maple', 'Cloud', 'Puffin', 'Wren', 'Wave',
  ];

  const ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ],
  };

  // App state
  const state = {
    socket: null,
    identity: null,
    aliasChosen: false,
    pendingAfterAlias: null,
    aliasPromptShown: false,
    identitySynced: false,
    pendingRouteRoomId: parseRoomIdFromPath(window.location.pathname),
    lobbyRooms: [],
    onlineUsers: 0,
    siteLock: { locked: false, reason: '', lockedAt: null },
    searchQuery: '',
    activeCategory: 'All',
    openOnly: false,
    createCategory: 'General',
    selectedSwatch: AVATAR_COLORS[0],
    pendingPasscodeRoomId: null,

    activeRoom: null,
    selfSocketId: null,
    messages: [],
    members: [],
    voicePeers: [],
    typingUsers: [],
    typingTimer: null,
    isEmittingTyping: false,
    unseenMessages: 0,

    // Voice state
    inVoice: false,
    muted: false,
    localStream: null,
    peerConnections: new Map(), // remoteSocketId -> RTCPeerConnection
    pendingCandidates: new Map(), // remoteSocketId -> RTCIceCandidateInit[]
    audioElements: new Map(), // remoteSocketId -> HTMLAudioElement
    audioContext: null,
    analysers: new Map(), // socketId -> { analyser, data }
    speakingSet: new Set(),
    speakingInterval: null,
  };

  // DOM helper
  const $ = (id) => document.getElementById(id);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function initials(name) {
    const cleaned = String(name || '?').trim();
    if (!cleaned) return '?';
    const parts = cleaned.split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return cleaned.slice(0, 2).toUpperCase();
  }

  function formatTime(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatHostedTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return `Hosted ${time}`;
    const date = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `Hosted ${date}, ${time}`;
  }

  function formatRelativeTime(ts) {
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    return `${diffDay}d ago`;
  }

  function parseRoomIdFromPath(pathname) {
    const match = String(pathname || '').match(/^\/room\/([a-z0-9]{4,12})\/?$/i);
    return match ? match[1].toLowerCase() : null;
  }

  function updateUrl(path, { replace = false } = {}) {
    if (window.location.pathname === path) return;
    if (replace) {
      window.history.replaceState({}, '', path);
    } else {
      window.history.pushState({}, '', path);
    }
  }

  function loadSavedIdentity() {
    try {
      const raw = window.localStorage.getItem(IDENTITY_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.name === 'string' && typeof parsed.color === 'string') {
        return {
          clientId: parsed.clientId,
          name: parsed.name,
          color: parsed.color,
          aliasChosen: Boolean(parsed.aliasChosen),
        };
      }
    } catch {
      // Ignore storage failures
    }
    return null;
  }

  function saveIdentity(identity, aliasChosen = state.aliasChosen) {
    try {
      window.localStorage.setItem(
        IDENTITY_KEY,
        JSON.stringify({
          clientId: identity.clientId,
          name: identity.name,
          color: identity.color,
          aliasChosen: Boolean(aliasChosen),
        })
      );
    } catch {
      // Ignore storage failures
    }
  }

  function generateLocalRandomName() {
    const adj = RANDOM_ADJECTIVES[Math.floor(Math.random() * RANDOM_ADJECTIVES.length)];
    const noun = RANDOM_NOUNS[Math.floor(Math.random() * RANDOM_NOUNS.length)];
    return `${adj} ${noun}`;
  }

  // Toast notifications
  function showToast(message, type = 'default', duration = 3200) {
    const stack = $('toastStack');
    const toast = el('div', `toast ${type === 'default' ? '' : type}`.trim(), message);
    stack.appendChild(toast);
    window.setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(-6px)';
      toast.style.transition = 'opacity 0.18s ease, transform 0.18s ease';
      window.setTimeout(() => toast.remove(), 200);
    }, duration);
  }

  // Theme
  function initTheme() {
    let saved = null;
    try {
      saved = window.localStorage.getItem(THEME_KEY);
    } catch {
      saved = null;
    }
    const theme = saved === 'dark' || saved === 'light' ? saved : 'light';
    document.documentElement.setAttribute('data-theme', theme);
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch {
      // Ignore
    }
  }

  // Modals
  function openModal(id, focusElId) {
    const modal = $(id);
    if (!modal) return;
    modal.hidden = false;
    if (focusElId) {
      window.setTimeout(() => $(focusElId)?.focus(), 20);
    }
  }

  function closeModal(id) {
    const modal = $(id);
    if (!modal) return;
    modal.hidden = true;
    if (id === 'identityModal') {
      state.pendingAfterAlias = null;
      if (state.pendingRouteRoomId) {
        state.pendingRouteRoomId = null;
        if (!state.activeRoom && window.location.pathname !== '/') {
          updateUrl('/', { replace: true });
        }
      }
    }
  }

  function closeTopModal() {
    const ids = ['confirmCloseModal', 'passcodeModal', 'identityModal', 'createRoomModal'];
    for (const id of ids) {
      if (!$(id).hidden) {
        closeModal(id);
        return true;
      }
    }
    return false;
  }

  // Identity UI
  function renderIdentityChip() {
    if (!state.identity) return;
    const avatar = $('selfAvatar');
    const displayName = state.aliasChosen ? state.identity.name : 'Student';
    $('selfNameLabel').textContent = displayName;
    avatar.textContent = initials(displayName);
    avatar.style.backgroundColor = state.identity.color;
  }

  function renderIdentityModalPreview() {
    const raw = $('identityNameInput').value.trim();
    const label = raw || 'Student';
    $('identityPreviewName').textContent = label;
    const avatar = $('identityPreviewAvatar');
    avatar.textContent = initials(label);
    avatar.style.backgroundColor = state.selectedSwatch;
  }

  function openAliasModal({
    mode = 'edit',
    title = 'Edit your alias',
    subtitle = 'Pick the name and color others will see in chat.',
    cancelLabel = 'Cancel',
    submitLabel = 'Save',
    afterSave = null,
    prefillCurrent = true,
  } = {}) {
    state.pendingAfterAlias = afterSave;
    $('identityModalTitle').textContent = title;
    $('identityModalSub').textContent = subtitle;
    $('identityCancelBtn').textContent = cancelLabel;
    $('identitySubmitBtn').textContent = submitLabel;
    $('identityError').hidden = true;

    const currentColor = state.identity?.color || AVATAR_COLORS[0];
    state.selectedSwatch = currentColor;
    $('identityNameInput').value = prefillCurrent && state.aliasChosen ? state.identity?.name || '' : 'Student';
    syncSwatchActive();
    renderIdentityModalPreview();
    openModal('identityModal', 'identityNameInput');
    window.setTimeout(() => $('identityNameInput').select(), 25);
  }

  function requireAlias(options, onReady) {
    if (state.aliasChosen) {
      onReady();
      return;
    }
    openAliasModal({
      mode: 'gate',
      title: options.title || 'Choose your alias',
      subtitle: options.subtitle || 'No login needed — pick the name others will see before you chat.',
      cancelLabel: options.cancelLabel || 'Cancel',
      submitLabel: options.submitLabel || 'Continue',
      prefillCurrent: false,
      afterSave: onReady,
    });
  }

  function buildColorSwatches() {
    const container = $('colorSwatches');
    container.textContent = '';
    for (const color of AVATAR_COLORS) {
      const btn = el('button', 'swatch-btn');
      btn.type = 'button';
      btn.style.backgroundColor = color;
      btn.dataset.color = color;
      btn.setAttribute('aria-label', `Select color ${color}`);
      btn.addEventListener('click', () => {
        state.selectedSwatch = color;
        syncSwatchActive();
        renderIdentityModalPreview();
      });
      container.appendChild(btn);
    }
  }

  function syncSwatchActive() {
    document.querySelectorAll('#colorSwatches .swatch-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.color === state.selectedSwatch);
    });
  }

  function buildEmojiPicker() {
    const popover = $('emojiPopover');
    popover.textContent = '';
    for (const emoji of COMPOSER_EMOJIS) {
      const btn = el('button', 'emoji-grid-btn', emoji);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        const input = $('messageInput');
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? input.value.length;
        input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
        const cursor = start + emoji.length;
        input.setSelectionRange(cursor, cursor);
        input.focus();
        resizeComposer();
        updateSendButtonState();
        popover.hidden = true;
      });
      popover.appendChild(btn);
    }
  }

  // Site lock enforcement in UI
  function applySiteLockState(nextLock, { announce = false } = {}) {
    const wasLocked = Boolean(state.siteLock?.locked);
    state.siteLock = {
      locked: Boolean(nextLock?.locked),
      reason: typeof nextLock?.reason === 'string' ? nextLock.reason : '',
      lockedAt: nextLock?.lockedAt || null,
    };
    const isLocked = state.siteLock.locked;

    document.body.classList.toggle('site-locked', isLocked);
    $('siteLockBanner').hidden = !isLocked;
    $('siteLockReasonText').textContent = state.siteLock.reason ? ` — ${state.siteLock.reason}` : '';

    // Disable create-room controls while locked
    for (const id of ['headerCreateRoomBtn', 'heroCreateRoomBtn', 'emptyStateActionBtn']) {
      const btn = $(id);
      if (btn) btn.disabled = isLocked;
    }

    // Close create modal if open while locked
    if (isLocked && !$('createRoomModal').hidden) {
      closeModal('createRoomModal');
    }

    // Disable chat composer & voice controls
    const msgInput = $('messageInput');
    msgInput.disabled = isLocked;
    msgInput.placeholder = isLocked
      ? 'Chat is locked by an administrator.'
      : 'Write a message... (Enter to send, Shift+Enter for new line)';
    $('emojiPickerBtn').disabled = isLocked;
    if (isLocked) {
      $('emojiPopover').hidden = true;
      stopTypingEmission();
      if (state.inVoice) {
        leaveVoice();
      }
      if (state.activeRoom) {
        state.typingUsers = [];
        renderTyping();
      }
    }
    updateSendButtonState();
    updateVoiceButtons();
    renderStats();

    if (state.activeRoom) {
      renderMessages();
    }

    if (announce && wasLocked !== isLocked) {
      showToast(
        isLocked
          ? 'Chat has been locked by an administrator.'
          : 'Chat is unlocked — you can talk again!',
        isLocked ? 'error' : 'success',
        3600
      );
    }
  }

  // Lobby rendering
  function renderStats() {
    const users = state.onlineUsers;
    const count = state.lobbyRooms.length;
    $('onlineCountLabel').textContent = state.siteLock.locked
      ? `${users} online · Locked`
      : `${users} online`;
    $('roomCountLabel').textContent = `${count} ${count === 1 ? 'room' : 'rooms'}`;
  }

  function getFilteredRooms() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.lobbyRooms.filter((room) => {
      if (state.activeCategory !== 'All' && room.category !== state.activeCategory) {
        return false;
      }
      if (state.openOnly && room.isLocked) {
        return false;
      }
      if (!q) return true;
      const haystack = `${room.title} ${room.topic} ${room.hostName} ${room.category} ${room.id}`.toLowerCase();
      return haystack.includes(q);
    });
  }

  function createLockSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon-xxs');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', '3');
    rect.setAttribute('y', '11');
    rect.setAttribute('width', '18');
    rect.setAttribute('height', '11');
    rect.setAttribute('rx', '2');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M7 11V7a5 5 0 0 1 10 0v4');
    svg.append(rect, path);
    return svg;
  }

  function createMicSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon-xxs');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path1 = document.createElementNS(ns, 'path');
    path1.setAttribute('d', 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z');
    const path2 = document.createElementNS(ns, 'path');
    path2.setAttribute('d', 'M19 10v2a7 7 0 0 1-14 0v-2');
    svg.append(path1, path2);
    return svg;
  }

  function renderLobby() {
    renderStats();
    const filtered = getFilteredRooms();
    $('filteredCountLabel').textContent = `${filtered.length} showing`;

    const grid = $('roomsGrid');
    const empty = $('emptyLobbyState');
    grid.textContent = '';

    if (filtered.length === 0) {
      empty.hidden = false;
      if (state.lobbyRooms.length === 0) {
        $('emptyStateTitle').textContent = 'No rooms are live yet';
        $('emptyStateDesc').textContent =
          'Host the first room and it will appear live for everyone who opens this page.';
        $('emptyStateActionBtn').querySelector('span').textContent = 'Host the first room';
      } else {
        $('emptyStateTitle').textContent = 'No matching rooms';
        $('emptyStateDesc').textContent =
          'Try clearing your search or category filter, or start a new room yourself.';
        $('emptyStateActionBtn').querySelector('span').textContent = 'Create a room';
      }
      return;
    }

    empty.hidden = true;

    for (const room of filtered) {
      const card = el('article', 'room-card');

      const top = el('div', 'room-card-top');
      const badges = el('div', 'room-badges');
      badges.appendChild(el('span', 'tag-pill', room.category));

      if (room.voiceCount > 0) {
        const voicePill = el('span', 'voice-pill');
        voicePill.appendChild(createMicSvg());
        voicePill.appendChild(document.createTextNode(`${room.voiceCount} in voice`));
        badges.appendChild(voicePill);
      }

      if (room.isLocked) {
        const lock = el('span', 'lock-badge');
        lock.title = 'Passcode required';
        lock.appendChild(createLockSvg());
        lock.appendChild(document.createTextNode('Passcode'));
        badges.appendChild(lock);
      }

      top.appendChild(badges);
      const timeEl = el('span', 'room-time', formatHostedTime(room.createdAt));
      timeEl.title = `Hosted at ${new Date(room.createdAt).toLocaleString()}`;
      top.appendChild(timeEl);

      const body = el('div', 'room-card-body');
      body.appendChild(el('h3', 'room-card-title', room.title));
      if (room.topic) {
        body.appendChild(el('p', 'room-card-topic', room.topic));
      }
      const hostLine = el('div', 'room-card-host');
      hostLine.appendChild(document.createTextNode('Hosted by '));
      hostLine.appendChild(el('strong', '', room.hostName));
      hostLine.appendChild(document.createTextNode(` · #${room.id}`));
      body.appendChild(hostLine);

      const footer = el('div', 'room-card-footer');
      const stackWrap = el('div', 'member-stack-wrap');
      const stack = el('div', 'avatar-stack');
      for (const m of room.previewMembers || []) {
        const av = el('span', 'stack-avatar', initials(m.name));
        av.style.backgroundColor = m.color;
        av.title = m.name;
        stack.appendChild(av);
      }
      if (room.previewMembers?.length) {
        stackWrap.appendChild(stack);
      }
      const isFull = room.memberCount >= room.maxUsers;
      const countText = el(
        'span',
        `member-count-text${isFull ? ' is-full' : ''}`,
        `${room.memberCount} / ${room.maxUsers}`
      );
      stackWrap.appendChild(countText);

      const isCurrentRoom = state.activeRoom?.id === room.id;
      const joinBtn = el(
        'button',
        `btn ${isCurrentRoom ? 'btn-outline' : 'btn-primary'} btn-sm`,
        isFull && !isCurrentRoom ? 'Full' : isCurrentRoom ? 'Open' : room.isLocked ? 'Unlock & join' : 'Join room'
      );
      joinBtn.type = 'button';
      if (isFull && !isCurrentRoom) {
        joinBtn.disabled = true;
      } else {
        joinBtn.addEventListener('click', () => {
          if (isCurrentRoom) {
            attemptJoinRoom(room.id);
            return;
          }
          requireAlias(
            {
              title: `Pick your alias to join`,
              subtitle: `Choose the name others in "${room.title}" will see before chatting.`,
              cancelLabel: 'Cancel',
              submitLabel: 'Save alias & join',
            },
            () => attemptJoinRoom(room.id)
          );
        });
      }

      footer.append(stackWrap, joinBtn);
      card.append(top, body, footer);
      grid.appendChild(card);
    }
  }

  // View switching
  function showLobbyView({ pushUrl = true } = {}) {
    $('appShell').classList.remove('in-room');
    $('roomView').hidden = true;
    $('lobbyView').hidden = false;
    closeMobileSidebar();
    if (pushUrl) updateUrl('/');
    document.title = 'kchat — Instant Rooms, No Login';
    renderLobby();
  }

  function showRoomView(room) {
    $('appShell').classList.add('in-room');
    $('lobbyView').hidden = true;
    $('roomView').hidden = false;
    updateUrl(`/room/${room.id}`);
    document.title = `${room.title} · kchat`;
    renderRoomHeader();
    renderMessages({ forceScroll: true });
    renderMembers();
    renderVoicePanel();
    renderTyping();
    if (!state.siteLock.locked) {
      window.setTimeout(() => $('messageInput').focus(), 40);
    }
  }

  // Room state helpers
  function isSelfHost() {
    if (!state.activeRoom || !state.selfSocketId) return false;
    const me = state.members.find((m) => m.socketId === state.selfSocketId);
    return Boolean(me?.isHost);
  }

  function renderRoomHeader() {
    const room = state.activeRoom;
    if (!room) return;
    $('activeRoomTitle').textContent = room.title;
    $('activeRoomCategory').textContent = room.category;
    $('activeRoomLock').hidden = !room.isLocked;
    const topicEl = $('activeRoomTopic');
    const hostedLabel = room.createdAt ? formatHostedTime(room.createdAt) : '';
    if (room.topic) {
      topicEl.textContent = hostedLabel ? `${room.topic} · ${hostedLabel}` : room.topic;
      topicEl.hidden = false;
    } else {
      topicEl.textContent = hostedLabel
        ? `Hosted by ${room.hostName} · ${hostedLabel}`
        : `Hosted by ${room.hostName}`;
      topicEl.hidden = false;
    }
    topicEl.title = room.createdAt ? `Hosted at ${new Date(room.createdAt).toLocaleString()}` : '';
    $('activeRoomCode').textContent = `#${room.id}`;
    $('activeRoomCount').textContent = String(state.members.length);
    $('closeRoomBtn').hidden = !isSelfHost();
    updateVoiceButtons();
  }

  function isNearBottom() {
    const scroller = $('messagesScroll');
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  }

  function scrollToBottom() {
    const scroller = $('messagesScroll');
    scroller.scrollTop = scroller.scrollHeight;
    state.unseenMessages = 0;
    $('scrollBottomBtn').hidden = true;
  }

  function renderMessages({ forceScroll = false } = {}) {
    const shouldStick = forceScroll || isNearBottom();
    const list = $('messagesList');
    list.textContent = '';

    let prevChat = null;

    for (const msg of state.messages) {
      if (msg.type === 'system') {
        prevChat = null;
        list.appendChild(el('div', 'system-msg', msg.text));
        continue;
      }

      const grouped =
        prevChat &&
        prevChat.senderClientId === msg.senderClientId &&
        msg.createdAt - prevChat.createdAt < 3 * 60 * 1000;

      const row = el('div', `msg-row${grouped ? ' grouped' : ' is-head'}`);
      row.dataset.messageId = msg.id;

      const avatarCol = el('div', 'msg-avatar-col');
      if (!grouped) {
        const av = el('span', 'msg-avatar', initials(msg.senderName));
        av.style.backgroundColor = msg.senderColor;
        avatarCol.appendChild(av);
      }

      const content = el('div', 'msg-content');
      if (!grouped) {
        const meta = el('div', 'msg-meta');
        meta.appendChild(el('span', 'msg-author', msg.senderName));
        if (msg.senderIsHost) {
          meta.appendChild(el('span', 'host-badge', 'Host'));
        }
        if (state.identity && msg.senderClientId === state.identity.clientId) {
          meta.appendChild(el('span', 'you-badge', 'you'));
        }
        meta.appendChild(el('span', 'msg-time', formatTime(msg.createdAt)));
        content.appendChild(meta);
      }

      content.appendChild(el('p', 'msg-text', msg.text));

      const reactionsWrap = el('div', 'msg-reactions');
      renderReactionsInto(reactionsWrap, msg.id, msg.reactions || {});
      content.appendChild(reactionsWrap);

      const quickBar = el('div', 'msg-quick-bar');
      for (const emoji of QUICK_REACTIONS) {
        const btn = el('button', 'quick-react-btn', emoji);
        btn.type = 'button';
        btn.title = `React with ${emoji}`;
        btn.addEventListener('click', () => {
          state.socket?.emit('chat:react', { messageId: msg.id, emoji });
        });
        quickBar.appendChild(btn);
      }

      row.append(avatarCol, content, quickBar);
      list.appendChild(row);
      prevChat = msg;
    }

    if (shouldStick) {
      scrollToBottom();
    } else if (state.unseenMessages > 0) {
      const btn = $('scrollBottomBtn');
      btn.querySelector('span').textContent =
        state.unseenMessages === 1 ? '1 new message' : `${state.unseenMessages} new messages`;
      btn.hidden = false;
    }
  }

  function renderReactionsInto(container, messageId, reactions) {
    container.textContent = '';
    const entries = Object.entries(reactions || {});
    if (entries.length === 0) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    for (const [emoji, clientIds] of entries) {
      const list = Array.isArray(clientIds) ? clientIds : [];
      if (list.length === 0) continue;
      const reacted = state.identity ? list.includes(state.identity.clientId) : false;
      const pill = el('button', `reaction-pill${reacted ? ' reacted' : ''}`);
      pill.type = 'button';
      pill.disabled = state.siteLock.locked;
      pill.appendChild(el('span', '', emoji));
      pill.appendChild(el('span', '', String(list.length)));
      pill.addEventListener('click', () => {
        if (state.siteLock.locked) return;
        state.socket?.emit('chat:react', { messageId, emoji });
      });
      container.appendChild(pill);
    }
  }

  function renderTyping() {
    const others = state.typingUsers.filter((u) => u.socketId !== state.selfSocketId);
    const row = $('typingRow');
    if (others.length === 0) {
      row.textContent = '';
    } else if (others.length === 1) {
      row.textContent = `${others[0].name} is typing...`;
    } else if (others.length === 2) {
      row.textContent = `${others[0].name} and ${others[1].name} are typing...`;
    } else {
      row.textContent = `${others.length} people are typing...`;
    }
  }

  function renderMembers() {
    const container = $('membersList');
    container.textContent = '';
    const room = state.activeRoom;
    if (!room) return;

    $('membersCapacityLabel').textContent = `${state.members.length} / ${room.maxUsers}`;
    $('activeRoomCount').textContent = String(state.members.length);
    const amHost = isSelfHost();

    for (const member of state.members) {
      const item = el('div', 'member-item');

      const avatar = el('div', 'member-item-avatar', initials(member.name));
      avatar.style.backgroundColor = member.color;
      avatar.appendChild(el('span', `member-online-dot${member.inVoice ? ' voice' : ''}`));

      const info = el('div', 'member-info');
      const nameRow = el('div', 'member-name-row');
      nameRow.appendChild(el('span', 'member-name', member.name));
      if (member.isHost) {
        nameRow.appendChild(el('span', 'host-badge', 'Host'));
      }
      if (member.socketId === state.selfSocketId) {
        nameRow.appendChild(el('span', 'you-badge', 'you'));
      }
      info.appendChild(nameRow);

      const subText = member.inVoice ? (member.muted ? 'In voice · muted' : 'In voice') : 'Chatting';
      info.appendChild(el('div', 'member-sub', subText));

      item.append(avatar, info);

      if (amHost && member.socketId !== state.selfSocketId) {
        const kickBtn = el('button', 'kick-btn', 'Remove');
        kickBtn.type = 'button';
        kickBtn.addEventListener('click', () => {
          state.socket?.emit('room:kick', { targetSocketId: member.socketId }, (res) => {
            if (!res?.ok && res?.error) showToast(res.error, 'error');
          });
        });
        item.appendChild(kickBtn);
      }

      container.appendChild(item);
    }
  }

  function renderVoicePanel() {
    const list = $('voicePeersList');
    list.textContent = '';

    const peers = state.voicePeers;
    $('voiceCountBadge').textContent = `${peers.length} live`;
    $('voiceLiveDot').classList.toggle('live', peers.length > 0);
    $('voiceEmptyText').hidden = peers.length > 0;

    for (const peer of peers) {
      const item = el('div', 'voice-peer-item');
      item.dataset.voiceSocketId = peer.socketId;
      const isSpeaking = !peer.muted && state.speakingSet.has(peer.socketId);
      const av = el('div', `voice-peer-avatar${isSpeaking ? ' speaking' : ''}`, initials(peer.name));
      av.style.backgroundColor = peer.color;
      item.appendChild(av);

      const label = peer.socketId === state.selfSocketId ? `${peer.name} (you)` : peer.name;
      item.appendChild(el('span', 'voice-peer-name', label));

      if (peer.muted) {
        item.appendChild(el('span', 'voice-muted-tag', 'Muted'));
      }
      list.appendChild(item);
    }

    updateVoiceButtons();
  }

  function updateVoiceButtons() {
    const headerBtn = $('headerVoiceBtn');
    const headerLabel = $('headerVoiceLabel');
    const joinBtn = $('sidebarJoinVoiceBtn');
    const locked = Boolean(state.siteLock?.locked);
    headerBtn.classList.toggle('active', state.inVoice);
    headerBtn.disabled = locked && !state.inVoice;
    joinBtn.disabled = locked;
    headerLabel.textContent = state.inVoice
      ? (state.muted ? 'Voice (muted)' : 'In voice')
      : (locked ? 'Voice locked' : 'Join voice');

    $('voiceControlsJoin').hidden = state.inVoice;
    $('voiceControlsActive').hidden = !state.inVoice;
    $('muteToggleLabel').textContent = state.muted ? 'Unmute' : 'Mute';
    $('muteToggleBtn').classList.toggle('btn-danger-soft', state.muted);
    $('muteToggleBtn').classList.toggle('btn-outline', !state.muted);
  }

  function closeMobileSidebar() {
    $('roomSidebar').classList.remove('open');
    $('sidebarBackdrop').hidden = true;
  }

  // Room actions
  function attemptJoinRoom(roomId, passcode = '') {
    if (!state.socket || !state.socket.connected) {
      showToast('Connecting to server, try again in a second...', 'error');
      return;
    }

    const cleanId = String(roomId || '').trim().toLowerCase();
    if (!cleanId) return;

    state.socket.emit('room:join', { roomId: cleanId, passcode }, (res) => {
      if (res?.ok) {
        closeModal('passcodeModal');
        state.pendingPasscodeRoomId = null;
        $('joinPasscodeInput').value = '';
        $('passcodeError').hidden = true;
        return;
      }

      if (res?.code === 'PASSCODE_REQUIRED' || res?.code === 'INVALID_PASSCODE') {
        state.pendingPasscodeRoomId = cleanId;
        $('passcodeModalSub').textContent = res.roomTitle
          ? `Enter the passcode to join "${res.roomTitle}".`
          : 'This room is passcode-protected.';
        const err = $('passcodeError');
        if (res.code === 'INVALID_PASSCODE') {
          err.textContent = res.error;
          err.hidden = false;
        } else {
          err.hidden = true;
        }
        openModal('passcodeModal', 'joinPasscodeInput');
        return;
      }

      if (res?.code === 'NOT_FOUND') {
        updateUrl('/', { replace: true });
      }
      showToast(res?.error || 'Could not join room.', 'error');
    });
  }

  function leaveCurrentRoom() {
    leaveVoice();
    stopTypingEmission();
    state.socket?.emit('room:leave', {}, () => {
      state.activeRoom = null;
      state.messages = [];
      state.members = [];
      state.voicePeers = [];
      state.typingUsers = [];
      showLobbyView();
    });
  }

  function resizeComposer() {
    const input = $('messageInput');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 132)}px`;
  }

  function updateSendButtonState() {
    $('sendBtn').disabled = state.siteLock.locked || !$('messageInput').value.trim();
  }

  function stopTypingEmission() {
    if (state.typingTimer) {
      clearTimeout(state.typingTimer);
      state.typingTimer = null;
    }
    if (state.isEmittingTyping) {
      state.isEmittingTyping = false;
      state.socket?.emit('chat:typing', { isTyping: false });
    }
  }

  // WebRTC Voice
  function ensureAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!state.audioContext) {
      state.audioContext = new AudioCtx();
    }
    if (state.audioContext.state === 'suspended') {
      state.audioContext.resume().catch(() => {});
    }
    return state.audioContext;
  }

  function attachSpeakingAnalyser(socketId, stream) {
    try {
      const ctx = ensureAudioContext();
      if (!ctx) return;
      detachSpeakingAnalyser(socketId);
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      state.analysers.set(socketId, {
        source,
        analyser,
        data: new Uint8Array(analyser.frequencyBinCount),
      });
    } catch {
      // Speaking ring is purely visual enhancement
    }
  }

  function detachSpeakingAnalyser(socketId) {
    const entry = state.analysers.get(socketId);
    if (entry) {
      try {
        entry.source.disconnect();
      } catch {
        // Ignore
      }
      state.analysers.delete(socketId);
    }
    state.speakingSet.delete(socketId);
  }

  function startSpeakingMonitor() {
    if (state.speakingInterval) return;
    state.speakingInterval = window.setInterval(() => {
      let changed = false;
      for (const [socketId, entry] of state.analysers.entries()) {
        entry.analyser.getByteFrequencyData(entry.data);
        let sum = 0;
        for (let i = 0; i < entry.data.length; i++) sum += entry.data[i];
        const avg = sum / entry.data.length;
        const isSpeaking = avg > 18 && !(socketId === state.selfSocketId && state.muted);
        const wasSpeaking = state.speakingSet.has(socketId);
        if (isSpeaking !== wasSpeaking) {
          if (isSpeaking) state.speakingSet.add(socketId);
          else state.speakingSet.delete(socketId);
          changed = true;
          const node = document.querySelector(`[data-voice-socket-id="${socketId}"] .voice-peer-avatar`);
          if (node) node.classList.toggle('speaking', isSpeaking);
        }
      }
      if (changed) {
        // DOM class already toggled smoothly
      }
    }, 90);
  }

  function stopSpeakingMonitor() {
    if (state.speakingInterval) {
      clearInterval(state.speakingInterval);
      state.speakingInterval = null;
    }
    for (const socketId of Array.from(state.analysers.keys())) {
      detachSpeakingAnalyser(socketId);
    }
    if (state.audioContext) {
      state.audioContext.close().catch(() => {});
      state.audioContext = null;
    }
  }

  function createPeerConnection(remoteSocketId) {
    closePeerConnection(remoteSocketId);

    const pc = new RTCPeerConnection(ICE_CONFIG);
    state.peerConnections.set(remoteSocketId, pc);

    if (state.localStream) {
      for (const track of state.localStream.getTracks()) {
        pc.addTrack(track, state.localStream);
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        state.socket?.emit('voice:signal', {
          targetSocketId: remoteSocketId,
          signal: { type: 'ice', candidate: event.candidate },
        });
      }
    };

    pc.ontrack = (event) => {
      const [remoteStream] = event.streams;
      if (!remoteStream) return;
      let audio = state.audioElements.get(remoteSocketId);
      if (!audio) {
        audio = document.createElement('audio');
        audio.autoplay = true;
        audio.playsInline = true;
        $('remoteAudioContainer').appendChild(audio);
        state.audioElements.set(remoteSocketId, audio);
      }
      audio.srcObject = remoteStream;
      audio.play().catch(() => {});
      attachSpeakingAnalyser(remoteSocketId, remoteStream);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        closePeerConnection(remoteSocketId);
      }
    };

    return pc;
  }

  function closePeerConnection(remoteSocketId) {
    const pc = state.peerConnections.get(remoteSocketId);
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore
      }
      state.peerConnections.delete(remoteSocketId);
    }
    const audio = state.audioElements.get(remoteSocketId);
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      state.audioElements.delete(remoteSocketId);
    }
    state.pendingCandidates.delete(remoteSocketId);
    detachSpeakingAnalyser(remoteSocketId);
  }

  async function flushPendingCandidates(remoteSocketId, pc) {
    const queued = state.pendingCandidates.get(remoteSocketId);
    if (!queued || queued.length === 0) return;
    state.pendingCandidates.delete(remoteSocketId);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidate
      }
    }
  }

  async function joinVoice() {
    if (state.inVoice || !state.activeRoom) return;
    if (state.siteLock.locked) {
      showToast('Chat and voice are locked by an administrator.', 'error');
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Voice requires microphone access over HTTPS or localhost.', 'error');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      state.localStream = stream;
      state.inVoice = true;
      state.muted = false;

      if (state.selfSocketId) {
        attachSpeakingAnalyser(state.selfSocketId, stream);
      }
      startSpeakingMonitor();

      state.socket.emit('voice:join', {}, async (res) => {
        if (!res?.ok) {
          leaveVoice();
          showToast(res?.error || 'Could not join voice.', 'error');
          return;
        }

        const existingPeers = res.peers || [];
        for (const peer of existingPeers) {
          try {
            const pc = createPeerConnection(peer.socketId);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            state.socket.emit('voice:signal', {
              targetSocketId: peer.socketId,
              signal: { type: 'offer', sdp: pc.localDescription },
            });
          } catch {
            closePeerConnection(peer.socketId);
          }
        }
        updateVoiceButtons();
        showToast('Joined live voice', 'success', 2000);
      });
    } catch {
      showToast('Microphone permission denied. You can still chat by text!', 'error');
    }
  }

  function leaveVoice() {
    const wasInVoice = state.inVoice;
    state.inVoice = false;
    state.muted = false;

    for (const remoteId of Array.from(state.peerConnections.keys())) {
      closePeerConnection(remoteId);
    }

    if (state.localStream) {
      for (const track of state.localStream.getTracks()) {
        track.stop();
      }
      state.localStream = null;
    }

    stopSpeakingMonitor();

    if (wasInVoice) {
      state.socket?.emit('voice:leave');
    }
    updateVoiceButtons();
  }

  function toggleMute() {
    if (!state.inVoice || !state.localStream) return;
    state.muted = !state.muted;
    for (const track of state.localStream.getAudioTracks()) {
      track.enabled = !state.muted;
    }
    state.socket?.emit('voice:mute', { muted: state.muted });
    updateVoiceButtons();
  }

  async function handleVoiceSignal(fromSocketId, signal) {
    if (!state.inVoice || !signal) return;
    try {
      if (signal.type === 'offer') {
        const pc = createPeerConnection(fromSocketId);
        await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
        await flushPendingCandidates(fromSocketId, pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        state.socket?.emit('voice:signal', {
          targetSocketId: fromSocketId,
          signal: { type: 'answer', sdp: pc.localDescription },
        });
      } else if (signal.type === 'answer') {
        const pc = state.peerConnections.get(fromSocketId);
        if (pc && pc.signalingState !== 'stable') {
          await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
          await flushPendingCandidates(fromSocketId, pc);
        }
      } else if (signal.type === 'ice' && signal.candidate) {
        const pc = state.peerConnections.get(fromSocketId);
        if (pc && pc.remoteDescription) {
          await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
        } else {
          const list = state.pendingCandidates.get(fromSocketId) || [];
          list.push(signal.candidate);
          state.pendingCandidates.set(fromSocketId, list);
        }
      }
    } catch {
      // Ignore transient WebRTC negotiation errors
    }
  }

  // Socket setup (native WebSocket on Cloudflare Workers / Durable Objects)
  function initSocket() {
    const socket = window.kchatConnect();
    state.socket = socket;

    socket.on('connect', () => {
      $('connectionBanner').hidden = true;
    });

    socket.on('disconnect', () => {
      $('connectionBannerText').textContent = 'Connection lost. Reconnecting...';
      $('connectionBanner').hidden = false;
      if (state.inVoice) leaveVoice();
    });

    const finishIdentitySync = (resolvedIdentity, { aliasChosen = false } = {}) => {
      state.identity = resolvedIdentity;
      state.selfSocketId = resolvedIdentity.socketId || socket.id;
      state.aliasChosen = Boolean(aliasChosen);
      saveIdentity(state.identity, state.aliasChosen);
      renderIdentityChip();
      state.identitySynced = true;

      if (state.activeRoom) {
        const roomToRejoin = state.activeRoom.id;
        state.socket.emit('room:join', { roomId: roomToRejoin }, (res) => {
          if (!res?.ok) {
            state.activeRoom = null;
            state.messages = [];
            state.members = [];
            state.voicePeers = [];
            state.typingUsers = [];
            showLobbyView();
            if (res?.code === 'PASSCODE_REQUIRED') {
              attemptJoinRoom(roomToRejoin);
            } else if (res?.error) {
              showToast(res.error, 'error');
            }
          }
        });
      } else if (state.pendingRouteRoomId) {
        if (state.aliasChosen) {
          handleInitialRouteIfNeeded();
        } else if (!state.aliasPromptShown) {
          state.aliasPromptShown = true;
          openAliasModal({
            mode: 'gate',
            title: 'Pick your alias to join',
            subtitle: 'No login needed — choose the name others will see before you enter the room.',
            cancelLabel: 'Browse lobby instead',
            submitLabel: 'Save alias & join',
            prefillCurrent: false,
            afterSave: () => handleInitialRouteIfNeeded(),
          });
        }
      } else {
        handleInitialRouteIfNeeded();
        if (!state.aliasChosen && !state.aliasPromptShown) {
          state.aliasPromptShown = true;
          openAliasModal({
            mode: 'gate',
            title: 'Choose your alias',
            subtitle: 'No login needed — pick the name others will see before you start chatting.',
            cancelLabel: 'Browse rooms first',
            submitLabel: 'Continue to kchat',
            prefillCurrent: false,
          });
        }
      }
    };

    socket.on('identity:ready', (serverIdentity) => {
      if (serverIdentity?.siteLock) {
        applySiteLockState(serverIdentity.siteLock, { announce: false });
      }
      const saved = loadSavedIdentity();
      if (saved) {
        socket.emit('identity:set', saved, (res) => {
          finishIdentitySync(
            res?.ok ? res.identity : serverIdentity,
            { aliasChosen: Boolean(saved.aliasChosen) }
          );
        });
      } else {
        finishIdentitySync(serverIdentity, { aliasChosen: false });
      }
    });

    socket.on('site:lock-changed', (lockState) => {
      applySiteLockState(lockState, { announce: true });
    });

    socket.on('lobby:update', (snapshot) => {
      state.lobbyRooms = Array.isArray(snapshot?.rooms) ? snapshot.rooms : [];
      state.onlineUsers = Number(snapshot?.onlineUsers) || 0;
      if (snapshot?.siteLock) {
        applySiteLockState(snapshot.siteLock, { announce: false });
      }
      if (!state.activeRoom) {
        renderLobby();
      } else {
        renderStats();
      }
    });

    socket.on('room:state', (payload) => {
      state.activeRoom = payload.room;
      state.selfSocketId = payload.selfSocketId || socket.id;
      state.messages = Array.isArray(payload.messages) ? payload.messages : [];
      state.members = Array.isArray(payload.members) ? payload.members : [];
      state.voicePeers = Array.isArray(payload.voicePeers) ? payload.voicePeers : [];
      state.typingUsers = Array.isArray(payload.typingUsers) ? payload.typingUsers : [];
      state.unseenMessages = 0;
      if (payload.siteLock) {
        applySiteLockState(payload.siteLock, { announce: false });
      }
      showRoomView(payload.room);
    });

    socket.on('room:member-joined', ({ member }) => {
      if (!member || !state.activeRoom) return;
      if (!state.members.some((m) => m.socketId === member.socketId)) {
        state.members.push(member);
      }
      renderRoomHeader();
      renderMembers();
    });

    socket.on('room:member-left', ({ socketId, newHostSocketId, newHostName }) => {
      if (!state.activeRoom) return;
      state.members = state.members.filter((m) => m.socketId !== socketId);
      state.voicePeers = state.voicePeers.filter((p) => p.socketId !== socketId);
      state.typingUsers = state.typingUsers.filter((t) => t.socketId !== socketId);
      closePeerConnection(socketId);

      if (newHostSocketId) {
        state.members = state.members.map((m) => ({
          ...m,
          isHost: m.socketId === newHostSocketId,
        }));
        if (newHostName) state.activeRoom.hostName = newHostName;
      }

      renderRoomHeader();
      renderMembers();
      renderVoicePanel();
      renderTyping();
    });

    socket.on('room:member-updated', ({ socketId, name, color, inVoice, muted }) => {
      if (!state.activeRoom) return;
      state.members = state.members.map((m) =>
        m.socketId === socketId ? { ...m, name, color, inVoice, muted } : m
      );
      state.voicePeers = state.voicePeers.map((p) =>
        p.socketId === socketId ? { ...p, name, color, muted } : p
      );
      const updatedMember = state.members.find((m) => m.socketId === socketId);
      if (updatedMember?.isHost && state.activeRoom) {
        state.activeRoom.hostName = name;
        renderRoomHeader();
      }
      renderMembers();
      renderVoicePanel();
    });

    socket.on('room:message', ({ message }) => {
      if (!message || !state.activeRoom) return;
      const wasNear = isNearBottom();
      const isMine = message.type === 'chat' && message.senderClientId === state.identity?.clientId;
      state.messages.push(message);
      if (state.messages.length > 200) {
        state.messages.splice(0, state.messages.length - 200);
      }
      if (!wasNear && !isMine && message.type === 'chat') {
        state.unseenMessages += 1;
      }
      renderMessages({ forceScroll: isMine });
    });

    socket.on('room:message-reactions', ({ messageId, reactions }) => {
      const msg = state.messages.find((m) => m.id === messageId);
      if (!msg) return;
      msg.reactions = reactions || {};
      const row = document.querySelector(`[data-message-id="${messageId}"] .msg-reactions`);
      if (row) {
        renderReactionsInto(row, messageId, msg.reactions);
      }
    });

    socket.on('room:typing', ({ typingUsers }) => {
      state.typingUsers = Array.isArray(typingUsers) ? typingUsers : [];
      renderTyping();
    });

    socket.on('room:closed', ({ reason }) => {
      leaveVoice();
      state.activeRoom = null;
      state.messages = [];
      state.members = [];
      state.voicePeers = [];
      state.typingUsers = [];
      showLobbyView();
      showToast(reason || 'Room closed.', 'default', 4000);
    });

    socket.on('room:kicked', ({ reason }) => {
      leaveVoice();
      state.activeRoom = null;
      state.messages = [];
      state.members = [];
      state.voicePeers = [];
      state.typingUsers = [];
      showLobbyView();
      showToast(reason || 'You were removed from the room.', 'error', 4500);
    });

    // Voice events
    socket.on('voice:user-joined', ({ peer }) => {
      if (!peer || !state.activeRoom) return;
      if (!state.voicePeers.some((p) => p.socketId === peer.socketId)) {
        state.voicePeers.push(peer);
      }
      state.members = state.members.map((m) =>
        m.socketId === peer.socketId ? { ...m, inVoice: true, muted: peer.muted } : m
      );
      renderMembers();
      renderVoicePanel();
    });

    socket.on('voice:user-left', ({ socketId }) => {
      if (!state.activeRoom) return;
      state.voicePeers = state.voicePeers.filter((p) => p.socketId !== socketId);
      state.members = state.members.map((m) =>
        m.socketId === socketId ? { ...m, inVoice: false, muted: false } : m
      );
      closePeerConnection(socketId);
      renderMembers();
      renderVoicePanel();
    });

    socket.on('voice:user-muted', ({ socketId, muted }) => {
      if (!state.activeRoom) return;
      state.voicePeers = state.voicePeers.map((p) =>
        p.socketId === socketId ? { ...p, muted } : p
      );
      state.members = state.members.map((m) =>
        m.socketId === socketId ? { ...m, muted } : m
      );
      renderMembers();
      renderVoicePanel();
    });

    socket.on('voice:signal', ({ fromSocketId, signal }) => {
      handleVoiceSignal(fromSocketId, signal);
    });
  }

  function handleInitialRouteIfNeeded() {
    if (state.pendingRouteRoomId) {
      const targetId = state.pendingRouteRoomId;
      state.pendingRouteRoomId = null;
      attemptJoinRoom(targetId);
    }
  }

  // Event listeners
  function bindEvents() {
    $('brandBtn').addEventListener('click', () => {
      if (state.activeRoom) {
        leaveCurrentRoom();
      } else {
        showLobbyView({ pushUrl: true });
      }
    });

    $('themeToggleBtn').addEventListener('click', toggleTheme);

    const openCreate = () => {
      if (state.siteLock.locked) {
        showToast('Creating rooms is disabled while the site is locked.', 'error');
        return;
      }
      requireAlias(
        {
          title: 'Pick your alias to host',
          subtitle: 'Choose the name people in the lobby will see as the room host.',
          cancelLabel: 'Cancel',
          submitLabel: 'Save alias & host',
        },
        () => {
          $('createRoomError').hidden = true;
          openModal('createRoomModal', 'roomTitleInput');
        }
      );
    };
    $('headerCreateRoomBtn').addEventListener('click', openCreate);
    $('heroCreateRoomBtn').addEventListener('click', openCreate);
    $('emptyStateActionBtn').addEventListener('click', openCreate);

    $('editIdentityBtn').addEventListener('click', () => {
      if (!state.identity) return;
      openAliasModal({
        mode: state.aliasChosen ? 'edit' : 'gate',
        title: state.aliasChosen ? 'Edit your alias' : 'Choose your alias',
        subtitle: 'No login needed — pick the name others will see when you chat.',
        cancelLabel: 'Cancel',
        submitLabel: state.aliasChosen ? 'Save' : 'Save alias',
        prefillCurrent: state.aliasChosen,
      });
    });

    $('identityNameInput').addEventListener('input', renderIdentityModalPreview);
    $('shuffleNameBtn').addEventListener('click', () => {
      $('identityNameInput').value = generateLocalRandomName();
      state.selectedSwatch = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
      syncSwatchActive();
      renderIdentityModalPreview();
    });

    $('identityForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('identityNameInput').value.trim();
      const err = $('identityError');
      if (name.length < 2) {
        err.textContent = 'Alias must be at least 2 characters.';
        err.hidden = false;
        $('identityNameInput').focus();
        return;
      }
      err.hidden = true;
      const submitBtn = $('identitySubmitBtn');
      submitBtn.disabled = true;
      state.socket?.emit(
        'identity:set',
        {
          clientId: state.identity?.clientId,
          name,
          color: state.selectedSwatch,
        },
        (res) => {
          submitBtn.disabled = false;
          if (res?.ok) {
            state.identity = res.identity;
            state.aliasChosen = true;
            saveIdentity(res.identity, true);
            renderIdentityChip();
            const callback = state.pendingAfterAlias;
            state.pendingAfterAlias = null;
            closeModal('identityModal');
            if (typeof callback === 'function') {
              callback();
            } else {
              showToast(`Chatting as ${res.identity.name}`, 'success', 2200);
            }
          } else {
            err.textContent = res?.error || 'Could not save alias.';
            err.hidden = false;
          }
        }
      );
    });

    // Lobby filters
    $('roomSearchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderLobby();
    });

    document.querySelectorAll('#categoryPills .pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('#categoryPills .pill').forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        state.activeCategory = pill.dataset.category;
        renderLobby();
      });
    });

    $('openOnlyToggle').addEventListener('click', (e) => {
      state.openOnly = !state.openOnly;
      e.currentTarget.setAttribute('aria-pressed', String(state.openOnly));
      renderLobby();
    });

    // Create room category selector
    document.querySelectorAll('#createCategoryGrid .chip-option').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('#createCategoryGrid .chip-option').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        state.createCategory = chip.dataset.value;
      });
    });

    $('createRoomForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const title = $('roomTitleInput').value.trim();
      const topic = $('roomTopicInput').value.trim();
      const maxUsers = Number($('roomCapacityInput').value) || 16;
      const passcode = $('roomPasscodeInput').value.trim();
      const err = $('createRoomError');

      if (title.length < 2) {
        err.textContent = 'Room name must be at least 2 characters.';
        err.hidden = false;
        return;
      }

      err.hidden = true;
      const submitBtn = $('submitCreateRoomBtn');
      submitBtn.disabled = true;

      state.socket?.emit(
        'room:create',
        { title, topic, category: state.createCategory, maxUsers, passcode },
        (res) => {
          submitBtn.disabled = false;
          if (!res?.ok) {
            err.textContent = res?.error || 'Could not create room.';
            err.hidden = false;
            return;
          }
          $('createRoomForm').reset();
          $('roomCapacityInput').value = '16';
          state.createCategory = 'General';
          document.querySelectorAll('#createCategoryGrid .chip-option').forEach((c) => {
            c.classList.toggle('active', c.dataset.value === 'General');
          });
          closeModal('createRoomModal');
          showToast('Room is live in the lobby!', 'success', 2400);
        }
      );
    });

    // Passcode form
    $('passcodeForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const passcode = $('joinPasscodeInput').value.trim();
      if (!state.pendingPasscodeRoomId || !passcode) return;
      attemptJoinRoom(state.pendingPasscodeRoomId, passcode);
    });

    // Modal close buttons & backdrop click
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    });

    // Room controls
    $('leaveRoomBtn').addEventListener('click', leaveCurrentRoom);

    $('copyLinkBtn').addEventListener('click', async () => {
      if (!state.activeRoom) return;
      const url = `${window.location.origin}/room/${state.activeRoom.id}`;
      try {
        await navigator.clipboard.writeText(url);
        showToast('Invite link copied!', 'success', 2000);
      } catch {
        showToast(`Share: ${url}`, 'default', 4000);
      }
    });

    $('closeRoomBtn').addEventListener('click', () => openModal('confirmCloseModal'));
    $('confirmCloseBtn').addEventListener('click', () => {
      closeModal('confirmCloseModal');
      state.socket?.emit('room:close', {}, (res) => {
        if (!res?.ok && res?.error) showToast(res.error, 'error');
      });
    });

    // Voice controls
    $('headerVoiceBtn').addEventListener('click', () => {
      if (state.inVoice) {
        toggleMute();
      } else {
        joinVoice();
      }
    });
    $('sidebarJoinVoiceBtn').addEventListener('click', joinVoice);
    $('leaveVoiceBtn').addEventListener('click', leaveVoice);
    $('muteToggleBtn').addEventListener('click', toggleMute);

    // Sidebar mobile drawer
    $('toggleSidebarBtn').addEventListener('click', () => {
      const open = $('roomSidebar').classList.toggle('open');
      $('sidebarBackdrop').hidden = !open;
    });
    $('closeSidebarBtn').addEventListener('click', closeMobileSidebar);
    $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);

    // Messages scroll
    $('messagesScroll').addEventListener('scroll', () => {
      if (isNearBottom()) {
        state.unseenMessages = 0;
        $('scrollBottomBtn').hidden = true;
      }
    });
    $('scrollBottomBtn').addEventListener('click', scrollToBottom);

    // Emoji popover
    $('emojiPickerBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('emojiPopover').hidden = !$('emojiPopover').hidden;
    });

    document.addEventListener('click', (e) => {
      const popover = $('emojiPopover');
      if (!popover.hidden && !popover.contains(e.target) && e.target !== $('emojiPickerBtn')) {
        popover.hidden = true;
      }
    });

    // Composer
    const input = $('messageInput');
    input.addEventListener('input', () => {
      resizeComposer();
      updateSendButtonState();
      if (!state.activeRoom) return;
      const hasText = input.value.trim().length > 0;
      if (hasText) {
        if (!state.isEmittingTyping) {
          state.isEmittingTyping = true;
          state.socket?.emit('chat:typing', { isTyping: true });
        }
        if (state.typingTimer) clearTimeout(state.typingTimer);
        state.typingTimer = window.setTimeout(() => {
          stopTypingEmission();
        }, 2200);
      } else {
        stopTypingEmission();
      }
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('chatForm').requestSubmit();
      }
    });

    input.addEventListener('blur', () => {
      stopTypingEmission();
    });

    $('chatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      if (!state.activeRoom) return;
      if (state.siteLock.locked) {
        showToast('Chat is locked by an administrator.', 'error');
        return;
      }
      const text = input.value.trim();
      if (!text) return;
      if (!state.aliasChosen) {
        requireAlias(
          {
            title: 'Choose your alias to chat',
            subtitle: 'Set the name others will see before sending your message.',
            cancelLabel: 'Cancel',
            submitLabel: 'Save & send',
          },
          () => $('chatForm').requestSubmit()
        );
        return;
      }

      stopTypingEmission();
      state.socket?.emit('chat:message', { text }, (res) => {
        if (res?.ok) {
          input.value = '';
          resizeComposer();
          updateSendButtonState();
        } else if (res?.error) {
          showToast(res.error, 'error');
        }
      });
    });

    // Keyboard Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('emojiPopover').hidden) {
          $('emojiPopover').hidden = true;
          return;
        }
        if (!closeTopModal()) {
          closeMobileSidebar();
        }
      }
    });

    // Browser back/forward navigation
    window.addEventListener('popstate', () => {
      const targetRoomId = parseRoomIdFromPath(window.location.pathname);
      if (targetRoomId && targetRoomId !== state.activeRoom?.id) {
        requireAlias(
          {
            title: 'Pick your alias to join',
            subtitle: 'Choose the name others will see before entering the room.',
            cancelLabel: 'Browse lobby instead',
            submitLabel: 'Save alias & join',
          },
          () => attemptJoinRoom(targetRoomId)
        );
      } else if (!targetRoomId && state.activeRoom) {
        leaveCurrentRoom();
      }
    });

    // Cleanly stop voice mic on page unload
    window.addEventListener('beforeunload', () => {
      if (state.localStream) {
        for (const track of state.localStream.getTracks()) track.stop();
      }
    });

    // Refresh relative timestamps every 30s while in lobby
    window.setInterval(() => {
      if (!state.activeRoom && state.lobbyRooms.length > 0) {
        renderLobby();
      }
    }, 30000);
  }

  // Bootstrap
  initTheme();
  buildColorSwatches();
  buildEmojiPicker();
  bindEvents();
  initSocket();
})();
