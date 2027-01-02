# kchat

An instant, no-login room chat and live voice app with a shared real-time lobby. Anyone can host a room, everyone visiting immediately sees it in the lobby, and anyone can click to join.

## Features

- **Zero login, pick your alias**: First-time visitors pick their own alias name and avatar color (with a `Random` button) before hosting, joining, or chatting — remembered in `localStorage` and editable anytime.
- **Live public room lobby**: Real-time updates via Socket.IO with search, category filters (`General`, `Hangout`, `Gaming`, `Study`, `Tech`, `Music`), and an `Open only` filter.
- **Host a room in seconds**: Title, optional topic, category, max capacity (`2–50`), and optional passcode (stored as a salted `scrypt` hash, never exposed in the lobby).
- **Direct room links**: Every room has a shareable URL (`/room/<code>`).
- **Real-time text chat**: Typing indicators, grouped messages, quick emoji reactions, emoji picker, and auto-scroll with unread jump pill.
- **Optional live voice chat**: Built-in WebRTC peer-to-peer audio inside any room with mute/unmute and speaking indicators (works over `localhost` or HTTPS).
- **Host controls**: Remove participants, close the room, and automatic host transfer when a host leaves. Empty rooms stay open for 15 seconds to survive accidental refreshes.
- **Light & dark themes**.
- **Separate Admin Panel (`/admin`)**: Login-protected admin dashboard to lock/unlock chat across the entire site (blocking messages, reactions, typing, voice, and new room creation immediately), display a custom lock message, inspect live counts, close rooms, and view/download/delete saved chat history from closed or expired rooms (persisted locally in `data/room-history.json`, gitignored).

## Free always-on hosting (Cloudflare Workers + Durable Objects)

**kchat** is ported to **Cloudflare Workers + SQLite Durable Objects** (`wrangler.toml`, `worker/index.js`, `worker/hub.js`, `public/ws-client.js`) — \$0 forever, HTTPS, native WebSockets with Hibernation, and persistent SQLite storage for rooms, chat history, and site lock state.

```bash
# Test locally on Cloudflare runtime
npm run cf:dev

# Sign in once and deploy live
npx wrangler login
npx wrangler secret put ADMIN_USERNAME
npx wrangler secret put ADMIN_PASSWORD
npm run cf:deploy
```

## Admin panel

Open `http://localhost:3000/admin`.

- Set fixed credentials via environment variables before starting the server:
  ```powershell
  $env:ADMIN_USERNAME="admin"
  $env:ADMIN_PASSWORD="your-strong-password"
  npm start
  ```
- If `ADMIN_PASSWORD` is not set, the server generates a random password at startup and prints it in the terminal logs.

## Run locally

```bash
npm install
npm start
```

Open `http://localhost:3000` in two browser tabs (or on another device on the same Wi-Fi network using the LAN URL printed in the terminal) to test live lobby updates and chat.

> Note: Browsers require HTTPS (or `localhost`) to access the microphone for live voice. Text chat works everywhere.
