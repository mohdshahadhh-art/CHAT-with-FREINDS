(() => {
  'use strict';

  function kchatConnect() {
    const listeners = new Map();
    const pendingAcks = new Map();
    let ackSeq = 1;
    let ws = null;
    let pingTimer = null;
    let reconnectTimer = null;
    let reconnectDelay = 1000;
    let manuallyClosed = false;

    const client = {
      id: null,
      connected: false,
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
        return client;
      },
      emit(event, payload, ack) {
        const hasAck = typeof ack === 'function';
        let finalPayload = payload;
        let ackFn = hasAck ? ack : null;
        if (typeof payload === 'function') {
          finalPayload = {};
          ackFn = payload;
        }
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          if (ackFn) ackFn({ ok: false, error: 'Not connected to server.' });
          return client;
        }
        const packet = { event, payload: finalPayload ?? {} };
        if (ackFn) {
          const id = ackSeq++;
          packet.ackId = id;
          pendingAcks.set(id, ackFn);
        }
        ws.send(JSON.stringify(packet));
        return client;
      },
      close() {
        manuallyClosed = true;
        clearTimers();
        if (ws) ws.close(1000, 'client closed');
      },
    };

    function dispatch(event, data) {
      const fns = listeners.get(event);
      if (!fns) return;
      for (const fn of fns) {
        try {
          fn(data);
        } catch (err) {
          console.error(`Handler error for ${event}:`, err);
        }
      }
    }

    function clearTimers() {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function failPendingAcks() {
      for (const [, fn] of pendingAcks.entries()) {
        try {
          fn({ ok: false, error: 'Connection lost.' });
        } catch {
          // Ignore
        }
      }
      pendingAcks.clear();
    }

    function open() {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws`;
      ws = new WebSocket(url);

      ws.addEventListener('open', () => {
        client.connected = true;
        reconnectDelay = 1000;
        clearTimers();
        pingTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 25000);
        dispatch('connect');
      });

      ws.addEventListener('message', (evt) => {
        if (evt.data === 'pong') return;
        let msg;
        try {
          msg = JSON.parse(String(evt.data));
        } catch {
          return;
        }
        if (msg.type === 'ack') {
          const fn = pendingAcks.get(msg.ackId);
          if (fn) {
            pendingAcks.delete(msg.ackId);
            fn(msg.data);
          }
          return;
        }
        if (msg.type === 'event') {
          if (msg.event === 'identity:ready' && msg.data?.socketId) {
            client.id = msg.data.socketId;
          }
          dispatch(msg.event, msg.data);
        }
      });

      ws.addEventListener('close', () => {
        const wasConnected = client.connected;
        client.connected = false;
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        failPendingAcks();
        if (wasConnected) dispatch('disconnect');
        if (!manuallyClosed) {
          reconnectTimer = window.setTimeout(open, reconnectDelay);
          reconnectDelay = Math.min(reconnectDelay * 1.8, 10000);
        }
      });

      ws.addEventListener('error', () => {
        // 'close' event handles reconnect
      });
    }

    open();
    return client;
  }

  window.kchatConnect = kchatConnect;
})();
