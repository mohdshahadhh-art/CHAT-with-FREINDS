(() => {
  'use strict';

  const THEME_KEY = 'kchat_theme_v1';
  const POLL_INTERVAL_MS = 3000;

  const state = {
    authenticated: false,
    username: null,
    siteLock: { locked: false, reason: '', lockedAt: null, lockedBy: null },
    pollTimer: null,
    reasonDirty: false,
    pendingConfirmAction: null,
    archives: [],
    lastArchiveCount: -1,
    historySearch: '',
    activeArchive: null,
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

  function initials(name) {
    const cleaned = String(name || '?').trim();
    if (!cleaned) return '?';
    const parts = cleaned.split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return cleaned.slice(0, 2).toUpperCase();
  }

  function formatDuration(startTs, endTs) {
    const sec = Math.max(0, Math.floor((endTs - startTs) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    const remMin = min % 60;
    return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
  }

  function openConfirm({ title, description, confirmLabel, onConfirm }) {
    $('adminConfirmTitle').textContent = title;
    $('adminConfirmDesc').textContent = description;
    $('executeCloseRoomBtn').textContent = confirmLabel || 'Confirm';
    state.pendingConfirmAction = onConfirm;
    $('adminConfirmModal').hidden = false;
  }

  function closeConfirm() {
    $('adminConfirmModal').hidden = true;
    state.pendingConfirmAction = null;
  }

  function formatDateTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return `Today, ${time}`;
    const date = d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
    return `${date}, ${time}`;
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
    if (dot) {
      dot.hidden = !locked;
      dot.style.background = 'var(--danger)';
    }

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
      const tdTime = el('td');
      tdTime.title = new Date(room.createdAt).toLocaleString();
      tdTime.appendChild(el('div', 'history-ended-reason', formatDateTime(room.createdAt)));
      tdTime.appendChild(el('div', 'history-ended-time', formatRelativeTime(room.createdAt)));

      const tdAct = el('td', 'align-right');
      const closeBtn = el('button', 'btn btn-danger-soft btn-sm', 'Close room');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', () => {
        openConfirm({
          title: `Close "${room.title}"?`,
          description: `${room.memberCount} ${room.memberCount === 1 ? 'person' : 'people'} will be returned to the lobby immediately. Chat history will be saved below.`,
          confirmLabel: 'Close room',
          onConfirm: async () => {
            const { status, ok, data } = await apiJson(`/api/admin/rooms/${encodeURIComponent(room.id)}`, {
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
            showToast(`Closed "${room.title}" — chat saved`, 'success', 2600);
            loadOverview({ silent: true });
            loadHistory({ silent: true });
          },
        });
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

  function renderHistoryTable() {
    const q = state.historySearch.trim().toLowerCase();
    const total = state.archives.length;
    $('historyCountPill').textContent = `${total} saved`;
    $('clearHistoryBtn').hidden = total === 0;

    const filtered = q
      ? state.archives.filter((a) => {
          const hay = `${a.title} ${a.topic} ${a.hostName} ${a.category} ${a.roomId} ${(a.participants || []).join(' ')} ${a.endedReason}`.toLowerCase();
          return hay.includes(q);
        })
      : state.archives;

    const wrap = $('historyTableWrap');
    const body = $('historyTableBody');
    const empty = $('adminEmptyHistory');
    body.textContent = '';

    if (filtered.length === 0) {
      wrap.hidden = true;
      empty.hidden = false;
      empty.textContent =
        total === 0
          ? 'No archived rooms yet. When a hosted room closes or becomes empty, its chat history appears here.'
          : 'No saved rooms match your search.';
      return;
    }

    wrap.hidden = false;
    empty.hidden = true;

    for (const item of filtered) {
      const tr = el('tr');

      const tdRoom = el('td');
      tdRoom.appendChild(el('div', 'table-room-title', item.title));
      const meta = el('div', 'table-room-meta');
      meta.appendChild(el('span', 'mono', `#${item.roomId}`));
      meta.appendChild(el('span', 'tag-pill', item.category));
      if (item.wasPasscodeProtected) meta.appendChild(el('span', 'lock-badge', 'Passcode'));
      tdRoom.appendChild(meta);

      const tdPeople = el('td');
      const participants = item.participants || [];
      tdPeople.appendChild(el('div', '', `Host: ${item.hostName}`));
      const pSub = el('div', 'table-room-meta', participants.length ? participants.join(', ') : 'None');
      tdPeople.appendChild(pSub);

      const tdMsgs = el('td', 'mono', `${item.chatMessageCount || 0} chat`);

      const tdHosted = el('td');
      tdHosted.title = new Date(item.createdAt).toLocaleString();
      tdHosted.appendChild(el('div', 'history-ended-reason', formatDateTime(item.createdAt)));
      tdHosted.appendChild(el('div', 'history-ended-time', `Duration ${formatDuration(item.createdAt, item.endedAt)}`));

      const tdEnded = el('td');
      tdEnded.title = new Date(item.endedAt).toLocaleString();
      tdEnded.appendChild(el('div', 'history-ended-reason', item.endedReason));
      tdEnded.appendChild(el('div', 'history-ended-time', formatDateTime(item.endedAt)));

      const tdAct = el('td', 'align-right');
      const group = el('div', 'history-action-group');
      const viewBtn = el('button', 'btn btn-outline btn-sm', 'View chat');
      viewBtn.type = 'button';
      viewBtn.addEventListener('click', () => openHistoryModal(item.archiveId));

      const delBtn = el('button', 'btn btn-danger-soft btn-sm', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => confirmDeleteArchive(item.archiveId, item.title));

      group.append(viewBtn, delBtn);
      tdAct.appendChild(group);

      tr.append(tdRoom, tdPeople, tdMsgs, tdHosted, tdEnded, tdAct);
      body.appendChild(tr);
    }
  }

  async function loadHistory({ silent = false } = {}) {
    const { status, ok, data } = await apiJson('/api/admin/history');
    if (status === 401) {
      setView('login');
      return;
    }
    if (!ok || !data.ok) {
      if (!silent) showToast(data.error || 'Could not load saved chat history.', 'error');
      return;
    }
    state.archives = Array.isArray(data.archives) ? data.archives : [];
    state.lastArchiveCount = state.archives.length;
    renderHistoryTable();
  }

  async function openHistoryModal(archiveId) {
    const { status, ok, data } = await apiJson(`/api/admin/history/${encodeURIComponent(archiveId)}`);
    if (status === 401) {
      setView('login');
      return;
    }
    if (!ok || !data.archive) {
      showToast(data.error || 'Could not open saved chat.', 'error');
      return;
    }

    const archive = data.archive;
    state.activeArchive = archive;
    $('historyModalTitle').textContent = archive.title;
    $('historyModalCategory').textContent = archive.category;
    const started = new Date(archive.createdAt).toLocaleString();
    const ended = new Date(archive.endedAt).toLocaleString();
    $('historyModalMeta').textContent =
      `#${archive.roomId} · Host: ${archive.hostName} · Hosted: ${started} · Ended: ${ended} (${archive.endedReason})`;

    const pRow = $('historyParticipantsRow');
    pRow.textContent = '';
    for (const name of archive.participants || []) {
      pRow.appendChild(el('span', 'history-participant-chip', name));
    }
    pRow.hidden = (archive.participants || []).length === 0;

    const transcript = $('historyTranscript');
    transcript.textContent = '';

    const messages = archive.messages || [];
    if (messages.length === 0) {
      transcript.appendChild(el('div', 'system-msg', 'No messages were recorded in this room.'));
    } else {
      for (const msg of messages) {
        if (msg.type === 'system') {
          transcript.appendChild(el('div', 'system-msg', msg.text));
          continue;
        }
        const row = el('div', 'history-msg-row');
        const av = el('span', 'history-msg-avatar', initials(msg.senderName));
        av.style.backgroundColor = msg.senderColor || '#0F9D78';

        const body = el('div', 'history-msg-body');
        const meta = el('div', 'history-msg-meta');
        meta.appendChild(el('span', 'history-msg-author', msg.senderName));
        if (msg.senderIsHost) meta.appendChild(el('span', 'host-badge', 'Host'));
        meta.appendChild(el('span', 'history-msg-time', new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
        body.appendChild(meta);
        body.appendChild(el('p', 'history-msg-text', msg.text));

        const reactionEntries = Object.entries(msg.reactions || {});
        if (reactionEntries.length > 0) {
          const rx = el('div', 'history-msg-reactions');
          for (const [emoji, count] of reactionEntries) {
            rx.appendChild(el('span', 'history-reaction-chip', `${emoji} ${count}`));
          }
          body.appendChild(rx);
        }

        row.append(av, body);
        transcript.appendChild(row);
      }
    }

    $('historyModal').hidden = false;
  }

  function closeHistoryModal() {
    $('historyModal').hidden = true;
    state.activeArchive = null;
  }

  function confirmDeleteArchive(archiveId, title) {
    openConfirm({
      title: `Delete "${title}" history?`,
      description: 'This permanently removes the saved transcript from the admin panel.',
      confirmLabel: 'Delete',
      onConfirm: async () => {
        const { status, ok, data } = await apiJson(`/api/admin/history/${encodeURIComponent(archiveId)}`, {
          method: 'DELETE',
        });
        if (status === 401) {
          setView('login');
          return;
        }
        if (!ok || !data.ok) {
          showToast(data.error || 'Could not delete record.', 'error');
          return;
        }
        if (state.activeArchive?.archiveId === archiveId) closeHistoryModal();
        showToast('Saved chat deleted', 'default', 2200);
        loadHistory({ silent: true });
      },
    });
  }

  function downloadActiveTranscript() {
    const archive = state.activeArchive;
    if (!archive) return;
    const lines = [
      `kchat Saved Room Transcript`,
      `Room: ${archive.title} (#${archive.roomId})`,
      `Category: ${archive.category}`,
      `Host: ${archive.hostName}`,
      `Topic: ${archive.topic || '(none)'}`,
      `Participants: ${(archive.participants || []).join(', ')}`,
      `Started: ${new Date(archive.createdAt).toLocaleString()}`,
      `Ended: ${new Date(archive.endedAt).toLocaleString()} (${archive.endedReason})`,
      ``,
      `--- Messages ---`,
    ];
    for (const msg of archive.messages || []) {
      const time = new Date(msg.createdAt).toLocaleString();
      if (msg.type === 'system') {
        lines.push(`[${time}] * ${msg.text}`);
      } else {
        lines.push(`[${time}] ${msg.senderName}${msg.senderIsHost ? ' (HOST)' : ''}: ${msg.text}`);
      }
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kchat-${archive.roomId}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function checkSession() {
    const { ok, data } = await apiJson('/api/admin/me');
    if (ok && data.authenticated) {
      state.authenticated = true;
      state.username = data.username || 'admin';
      $('adminUserLabel').textContent = state.username;
      setView('dashboard');
      await Promise.all([loadOverview({ silent: false }), loadHistory({ silent: false })]);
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

    const archiveCount = Number(data.stats?.archivedRoomCount ?? 0);
    if (archiveCount !== state.lastArchiveCount) {
      loadHistory({ silent: true });
    }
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
      await Promise.all([loadOverview({ silent: false }), loadHistory({ silent: false })]);
      showToast('Signed in to Admin Panel', 'success', 2200);
    });

    $('logoutBtn').addEventListener('click', async () => {
      await apiJson('/api/admin/logout', { method: 'POST' });
      state.authenticated = false;
      state.reasonDirty = false;
      state.lastArchiveCount = -1;
      state.archives = [];
      closeHistoryModal();
      closeConfirm();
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
      loadHistory({ silent: false });
    });

    $('historySearchInput').addEventListener('input', (e) => {
      state.historySearch = e.target.value;
      renderHistoryTable();
    });

    $('clearHistoryBtn').addEventListener('click', () => {
      openConfirm({
        title: 'Clear all saved chat history?',
        description: `This permanently deletes all ${state.archives.length} archived room transcripts.`,
        confirmLabel: 'Clear all',
        onConfirm: async () => {
          const { status, ok, data } = await apiJson('/api/admin/history', { method: 'DELETE' });
          if (status === 401) {
            setView('login');
            return;
          }
          if (!ok || !data.ok) {
            showToast(data.error || 'Could not clear history.', 'error');
            return;
          }
          closeHistoryModal();
          showToast('All saved history cleared', 'default', 2400);
          loadHistory({ silent: true });
        },
      });
    });

    $('cancelConfirmBtn').addEventListener('click', closeConfirm);
    $('keepRoomBtn').addEventListener('click', closeConfirm);
    $('adminConfirmModal').addEventListener('click', (e) => {
      if (e.target === $('adminConfirmModal')) closeConfirm();
    });

    $('executeCloseRoomBtn').addEventListener('click', async () => {
      const action = state.pendingConfirmAction;
      closeConfirm();
      if (typeof action === 'function') {
        await action();
      }
    });

    $('closeHistoryModalBtn').addEventListener('click', closeHistoryModal);
    $('doneHistoryModalBtn').addEventListener('click', closeHistoryModal);
    $('historyModal').addEventListener('click', (e) => {
      if (e.target === $('historyModal')) closeHistoryModal();
    });
    $('downloadTranscriptBtn').addEventListener('click', downloadActiveTranscript);
    $('deleteArchiveFromModalBtn').addEventListener('click', () => {
      if (!state.activeArchive) return;
      confirmDeleteArchive(state.activeArchive.archiveId, state.activeArchive.title);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('adminConfirmModal').hidden) {
          closeConfirm();
        } else if (!$('historyModal').hidden) {
          closeHistoryModal();
        }
      }
    });
  }

  initTheme();
  bindEvents();
  checkSession();
})();
