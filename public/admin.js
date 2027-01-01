(() => {
  'use strict';

  const THEME_KEY = 'dropin_theme_v1';
  const POLL_INTERVAL_MS = 3000;

  const state = {
    authenticated: false,
    username: null,
    siteLock: { locked: false, reason: '', lockedAt: null, lockedBy: null },
    pollTimer: null,
    reasonDirty: false,
    pendingCloseRoomId: null,
    pendingCloseRoomTitle: '',
  };

  const $ = (id) => document.getElementById(id);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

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

  function formatRelativeTime(ts) {
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function setView(mode) {
    $('adminLoading').hidden = true;
    $('loginView').hidden = mode !== 'login';
    $('dashboardView').hidden = mode !== 'dashboard';
    if (mode === 'login') {
      stopPolling();
      window.setTimeout(() => $('adminUsernameInput').focus(), 20);
    } else {
      startPolling();
    }
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = window.setInterval(() => {
      loadOverview({ silent: true });
    }, POLL_INTERVAL_MS);
  }

  function renderLockCard() {
    const { locked, reason, lockedAt, lockedBy } = state.siteLock;
    const card = $('lockCard');
    const pill = $('lockStatusPill');
    const dot = $('headerBrandDot');
    const btn = $('toggleLockBtn');
    const btnText = $('toggleLockBtnText');
    const updateBtn = $('updateReasonBtn');
    const meta = $('lockMeta');

    card.classList.toggle('is-locked', locked);
    pill.classList.toggle('locked', locked);
    pill.classList.toggle('open', !locked);
    $('lockStatusText').textContent = locked ? 'Locked — Chat disabled' : 'Unlocked — Chat active';
    dot.style.background = locked ? 'var(--danger)' : 'var(--accent)';

    const statStatus = $('statChatStatus');
    statStatus.textContent = locked ? 'Locked' : 'Open';
    statStatus.classList.toggle('locked', locked);
    statStatus.classList.toggle('open', !locked);

    if (locked) {
      btn.classList.remove('btn-danger');
      btn.classList.add('btn-unlock');
      btnText.textContent = 'Unlock website';
      updateBtn.hidden = false;
      const when = lockedAt ? new Date(lockedAt).toLocaleString() : '';
      meta.textContent = `Locked${lockedBy ? ` by ${lockedBy}` : ''}${when ? ` · ${when}` : ''}`;
      meta.hidden = false;
    } else {
      btn.classList.remove('btn-unlock');
      btn.classList.add('btn-danger');
      btnText.textContent = 'Lock website';
      updateBtn.hidden = true;
      meta.hidden = true;
    }

    const input = $('lockReasonInput');
    if (!state.reasonDirty && document.activeElement !== input) {
      input.value = reason || '';
    }
  }

  function renderRoomsTable(rooms) {
    const body = $('roomsTableBody');
    const wrap = $('roomsTableWrap');
    const empty = $('adminEmptyRooms');
    body.textContent = '';

    if (!rooms || rooms.length === 0) {
      wrap.hidden = true;
      empty.hidden = false;
      return;
    }

    wrap.hidden = false;
    empty.hidden = true;

    for (const room of rooms) {
      const tr = el('tr');

      const tdRoom = el('td');
      tdRoom.appendChild(el('div', 'table-room-title', room.title));
      const meta = el('div', 'table-room-meta');
      meta.appendChild(el('span', 'mono', `#${room.id}`));
      if (room.isLocked) {
        meta.appendChild(el('span', 'lock-badge', 'Passcode'));
      }
      tdRoom.appendChild(meta);

      const tdHost = el('td', '', room.hostName);
      const tdCat = el('td');
      tdCat.appendChild(el('span', 'tag-pill', room.category));
      const tdPeople = el('td', 'mono', `${room.memberCount} / ${room.maxUsers}`);
      const tdVoice = el('td', 'mono', String(room.voiceCount || 0));
      const tdTime = el('td', '', formatRelativeTime(room.createdAt));

      const tdAct = el('td', 'align-right');
      const closeBtn = el('button', 'btn btn-danger-soft btn-sm', 'Close room');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', () => {
        state.pendingCloseRoomId = room.id;
        state.pendingCloseRoomTitle = room.title;
        $('adminConfirmTitle').textContent = `Close "${room.title}"?`;
        $('adminConfirmDesc').textContent =
          `${room.memberCount} ${room.memberCount === 1 ? 'person' : 'people'} will be returned to the lobby immediately.`;
        $('adminConfirmModal').hidden = false;
      });
      tdAct.appendChild(closeBtn);

      tr.append(tdRoom, tdHost, tdCat, tdPeople, tdVoice, tdTime, tdAct);
      body.appendChild(tr);
    }
  }

  async function apiJson(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, data };
  }

  async function checkSession() {
    const { ok, data } = await apiJson('/api/admin/me');
    if (ok && data.authenticated) {
      state.authenticated = true;
      state.username = data.username || 'admin';
      $('adminUserLabel').textContent = state.username;
      setView('dashboard');
      await loadOverview({ silent: false });
    } else {
      state.authenticated = false;
      setView('login');
    }
  }

  async function loadOverview({ silent = false } = {}) {
    const { status, ok, data } = await apiJson('/api/admin/overview');
    if (status === 401) {
      state.authenticated = false;
      setView('login');
      const err = $('loginError');
      err.textContent = 'Your session expired. Please sign in again.';
      err.hidden = false;
      return;
    }
    if (!ok || !data.ok) {
      if (!silent) showToast(data.error || 'Could not load admin overview.', 'error');
      return;
    }

    state.siteLock = data.siteLock || state.siteLock;
    $('adminUserLabel').textContent = data.username || state.username || 'admin';
    $('statOnlineUsers').textContent = String(data.stats?.onlineUsers ?? 0);
    $('statRoomCount').textContent = String(data.stats?.roomCount ?? 0);
    $('statVoiceUsers').textContent = String(data.stats?.voiceUsers ?? 0);
    renderLockCard();
    renderRoomsTable(data.rooms || []);
  }

  async function setSiteLock(locked, reason) {
    const toggleBtn = $('toggleLockBtn');
    const updateBtn = $('updateReasonBtn');
    toggleBtn.disabled = true;
    updateBtn.disabled = true;

    const { status, ok, data } = await apiJson('/api/admin/lock', {
      method: 'POST',
      body: JSON.stringify({ locked, reason }),
    });

    toggleBtn.disabled = false;
    updateBtn.disabled = false;

    if (status === 401) {
      setView('login');
      return;
    }
    if (!ok || !data.ok) {
      showToast(data.error || 'Could not update site lock.', 'error');
      return;
    }

    state.reasonDirty = false;
    state.siteLock = data.siteLock;
    renderLockCard();
    showToast(
      locked
        ? 'Website locked — chat is disabled for everyone.'
        : 'Website unlocked — chat is open again.',
      locked ? 'default' : 'success'
    );
    loadOverview({ silent: true });
  }

  function bindEvents() {
    $('loginThemeToggle').addEventListener('click', toggleTheme);
    $('dashThemeToggle').addEventListener('click', toggleTheme);

    $('togglePasswordBtn').addEventListener('click', () => {
      const input = $('adminPasswordInput');
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      $('togglePasswordBtn').textContent = showing ? 'Show' : 'Hide';
    });

    $('loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = $('adminUsernameInput').value.trim();
      const password = $('adminPasswordInput').value;
      const err = $('loginError');
      const btn = $('loginSubmitBtn');

      err.hidden = true;
      btn.disabled = true;

      const { ok, data } = await apiJson('/api/admin/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });

      btn.disabled = false;

      if (!ok || !data.ok) {
        err.textContent = data.error || 'Invalid credentials.';
        err.hidden = false;
        $('adminPasswordInput').select();
        return;
      }

      $('adminPasswordInput').value = '';
      state.authenticated = true;
      state.username = data.username || username;
      $('adminUserLabel').textContent = state.username;
      setView('dashboard');
      await loadOverview({ silent: false });
      showToast('Signed in to Admin Panel', 'success', 2200);
    });

    $('logoutBtn').addEventListener('click', async () => {
      await apiJson('/api/admin/logout', { method: 'POST' });
      state.authenticated = false;
      state.reasonDirty = false;
      setView('login');
      showToast('Signed out', 'default', 2000);
    });

    $('lockReasonInput').addEventListener('input', () => {
      state.reasonDirty = true;
    });

    $('toggleLockBtn').addEventListener('click', () => {
      const nextLocked = !state.siteLock.locked;
      const reason = $('lockReasonInput').value.trim();
      setSiteLock(nextLocked, nextLocked ? reason : '');
    });

    $('updateReasonBtn').addEventListener('click', () => {
      if (!state.siteLock.locked) return;
      setSiteLock(true, $('lockReasonInput').value.trim());
    });

    $('refreshBtn').addEventListener('click', () => {
      loadOverview({ silent: false });
    });

    const closeModal = () => {
      $('adminConfirmModal').hidden = true;
      state.pendingCloseRoomId = null;
      state.pendingCloseRoomTitle = '';
    };
    $('cancelConfirmBtn').addEventListener('click', closeModal);
    $('keepRoomBtn').addEventListener('click', closeModal);
    $('adminConfirmModal').addEventListener('click', (e) => {
      if (e.target === $('adminConfirmModal')) closeModal();
    });

    $('executeCloseRoomBtn').addEventListener('click', async () => {
      const roomId = state.pendingCloseRoomId;
      if (!roomId) return;
      const title = state.pendingCloseRoomTitle;
      closeModal();

      const { status, ok, data } = await apiJson(`/api/admin/rooms/${encodeURIComponent(roomId)}`, {
        method: 'DELETE',
      });
      if (status === 401) {
        setView('login');
        return;
      }
      if (!ok || !data.ok) {
        showToast(data.error || 'Could not close room.', 'error');
        return;
      }
      showToast(`Closed "${title}"`, 'success', 2400);
      loadOverview({ silent: true });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('adminConfirmModal').hidden) {
        closeModal();
      }
    });
  }

  initTheme();
  bindEvents();
  checkSession();
})();
