# DropLink

> **Send files. Not uploads.**  
> Private peer-to-peer large file transfers (20 GB, 50 GB, 100 GB+) over encrypted WebRTC DataChannels with zero cloud storage.

DropLink streams files directly between peers on separate networks or on the same local network without uploading payloads to cloud storage, configuring router port forwarding, or owning a custom domain.

---

## Key Capabilities

- **Direct Peer-to-Peer Streaming**: File chunks travel strictly over DTLS-encrypted `RTCDataChannel`s. The signalling server handles room membership and SDP/ICE negotiation only and hard-rejects binary WebSocket frames.
- **Multi-Peer Mesh Rooms**: Create 1-on-1 rooms (default `2` participants) or group rooms up to `10` participants (configurable up to `50` via `MAX_ROOM_PARTICIPANTS`). The host can expand or reduce room capacity live inside an active room using the **Add person** / `-` controls without recreating the link.
- **Independent Multi-Peer Downloads**: Recipients see incoming offers in **Incoming Downloads** with explicit **Download** and **Save Copy** controls. Slow receivers do not block transfers to faster peers.
- **3-Tier Disk Streaming & Persistent Resume**:
  1. **OPFS Dedicated Worker + Browser Downloads Manager (`Ctrl+J`)** (Default in Chrome, Edge, and Firefox on HTTPS or `localhost`): Streams crash-safely to disk outside JS heap memory via `createSyncAccessHandle`, verifies SHA-256, and exports directly into the browser Downloads Manager (`Ctrl+J`) and default Downloads folder without an upfront Save-As prompt.
  2. **File System Access API (`showSaveFilePicker`)**: Automatically used on Chrome / Edge Desktop when a file exceeds available OPFS quota, or when **Ask Save Location (Bypass Ctrl+J)** is enabled in **Settings** for direct-to-folder 50 GB - 100 GB+ transfers.
  3. **Bounded Memory Fallback** (Incognito / non-HTTPS LAN access): Safely handles files up to 256 MB (exporting to `Ctrl+J` Downloads) while blocking oversized transfers to prevent browser out-of-memory crashes.
- **End-to-End Integrity Verification**: Per-frame `DLC1` headers carry IEEE CRC32 checksums (plus optional per-chunk SHA-256), and whole-file SHA-256 verification runs incrementally in `src/workers/sha256.worker.ts` with constant memory overhead.
- **NAT Traversal & Diagnostics**: WebRTC Perfect Negotiation, trickle ICE, automatic STUN preflight Symmetric-NAT detection, ICE restarts, live RTT/throughput telemetry, and optional ephemeral HMAC-SHA1 TURN relay fallback.
---

## Local Development

### Prerequisites

- Node.js 20+ (tested on Node 24)
- npm 10+

### Setup

1. Install dependencies for both the web app and the signalling server:
   ```bash
   npm install
   npm --prefix signalling install
   ```
2. Create a local environment file from `.env.example`:
   ```bash
   cp .env.example .env.local
   ```
   Windows PowerShell:
   ```powershell
   Copy-Item .env.example .env.local
   ```
3. Start the Next.js app (`http://localhost:3000`) and signalling server (`ws://localhost:8080`):
   ```bash
   npm run dev
   ```
4. Open `http://localhost:3000`, optionally stage files and set room capacity (`2` to `10` people), click **Create Transfer**, and open the generated `#t=` URL on receiving devices.

---

## Environment Variables

See `.env.example` for complete documentation.

| Variable | Scope | Description |
| --- | --- | --- |
| `NEXT_PUBLIC_SIGNALLING_URL` | Frontend | WebSocket URL of the signalling server (`ws://localhost:8080` locally, `wss://...` in production). |
| `NEXT_PUBLIC_STUN_URLS` | Frontend | Comma-separated STUN URLs (Google and Cloudflare STUN pool by default). |
| `NEXT_PUBLIC_APP_URL` | Frontend | Optional canonical app origin. |
| `TURN_URLS` | Server-only | Comma-separated `turn:` / `turns:` URLs (UDP, TCP, TLS). |
| `TURN_SHARED_SECRET` | Server-only | Coturn `--static-auth-secret` for generating short-lived HMAC-SHA1 credentials. Never prefix with `NEXT_PUBLIC_`. |
| `TURN_CREDENTIAL_TTL_SECONDS` | Server-only | Validity window for ephemeral TURN credentials (default `3600`). |
| `TURN_STATIC_USERNAME` / `TURN_STATIC_CREDENTIAL` | Server-only | Optional static credentials for managed TURN providers without HMAC secrets. |
| `TURN_TOKEN_SIGNING_SECRET` | Server-only | Optional shared secret for room-bound `/api/turn-credentials` verification. |
| `PORT` / `SIGNALLING_PORT` | Signalling | Listening port (`PORT` takes precedence; default `8080`, binds `0.0.0.0`). |
| `ALLOWED_ORIGINS` | Signalling | Comma-separated allowed browser origins in production (supports wildcards such as `https://your-app-*.vercel.app`). |
| `MAX_ROOM_PARTICIPANTS` | Signalling | Maximum allowed participants per room (default `10`, range `2`-`50`). |
| `ROOM_IDLE_TTL_MS` | Signalling | Idle room expiration in ms (default `1800000` / 30 min). |
| `ROOM_MAX_TTL_MS` | Signalling | Maximum room lifetime in ms (default `86400000` / 24 hr). |
| `SENDER_RECONNECT_GRACE_MS` | Signalling | Grace period for peer reconnects after network drops (default `120000` / 2 min). |
| `RATE_LIMIT_CONNECTIONS_PER_MIN` | Signalling | Per-IP WebSocket connection rate limit (default `60`). |
| `RATE_LIMIT_MESSAGES_PER_10S` | Signalling | Per-socket signalling message rate limit (default `160`). |
| `MAX_WS_PAYLOAD_BYTES` | Signalling | Maximum WebSocket text frame size in bytes (default `65536`). |

---

## Production Deployment

### 1. Signalling Server (`signalling/` on Render, Railway, Fly.io, or VPS)

- **Root Directory**: `signalling`
- **Build Command**: `npm install --include=dev && npm run build`
- **Start Command**: `npm start`
- **Health Check Path**: `/health` (`GET` / `HEAD`)
- **Environment Variables**:
  - `ALLOWED_ORIGINS=https://<your-vercel-project>.vercel.app,https://<your-vercel-project>-*.vercel.app`
  - `MAX_ROOM_PARTICIPANTS=10`
  - Optional: `TURN_URLS`, `TURN_SHARED_SECRET`, `TURN_CREDENTIAL_TTL_SECONDS=3600`

### 2. Frontend (Next.js on Vercel)

- **Framework Preset**: Next.js (Root Directory `.`)
- **Build Command**: `npm run build`
- **Environment Variables**:
  - `NEXT_PUBLIC_SIGNALLING_URL=wss://<your-signalling-host>`
  - `NEXT_PUBLIC_STUN_URLS=stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302,stun:stun.cloudflare.com:3478,stun:stun2.l.google.com:19302`
  - Optional server-only TURN variables (`TURN_URLS`, `TURN_SHARED_SECRET`) if issuing credentials from `/api/turn-credentials`.

---

## STUN & TURN Notes

- **STUN First**: DropLink always attempts direct host-to-host and STUN-assisted P2P first, including dual-stack IPv6 candidates when both networks provide IPv6.
- **Escalation Pipeline**: If direct connectivity fails after the initial 12s handshake, DropLink runs a 10s ICE restart and falls back to TURN relay only if TURN is configured and enabled.
- **Same-Network / Symmetric NAT**: If both peers are on a network where mDNS `.local` discovery is blocked by a firewall or Wi-Fi AP isolation, or where the router disables NAT loopback (hairpinning), configure a TURN server (`TURN_URLS` + `TURN_SHARED_SECRET`) so connections can fall back cleanly.
- **Coturn Reference (`/etc/turnserver.conf`)**:
  ```conf
  listening-port=3478
  tls-listening-port=5349
  fingerprint
  lt-cred-mech
  use-auth-secret
  static-auth-secret=<SAME_AS_TURN_SHARED_SECRET>
  realm=turn.example.com
  min-port=49152
  max-port=65535
  no-loopback-peers
  no-multicast-peers
  ```
  Configure `TURN_URLS` across UDP, TCP, and TLS:
  `turn:host:3478?transport=udp,turn:host:3478?transport=tcp,turns:host:5349?transport=tcp`

---

## Browser Compatibility

| Browser | Receive Storage Mode | Resume Across Restart | 20 GB - 100 GB+ Support |
| --- | --- | --- | --- |
| **Google Chrome (Desktop)** | OPFS -> Browser Downloads (`Ctrl+J`) by default; optional File System Access (`showSaveFilePicker`) in Settings or above OPFS quota | Yes (OPFS checkpoint / persisted handle + bitmap) | Yes (enable **Ask Save Location** in Settings for multi-10 GB direct disk writes) |
| **Microsoft Edge (Desktop)** | OPFS -> Browser Downloads (`Ctrl+J`) by default; optional File System Access (`showSaveFilePicker`) in Settings or above OPFS quota | Yes | Yes |
| **Mozilla Firefox** | OPFS Worker (`createSyncAccessHandle`) -> Browser Downloads (`Ctrl+J`) | Yes | Subject to Firefox origin storage quota |
| **Private / Incognito / Non-HTTPS LAN** | Bounded memory fallback -> Browser Downloads (`Ctrl+J`, capped at 256 MB) | No | Files over 256 MB blocked to prevent OOM |

---

## Verification & Testing

```bash
npm run typecheck   # Type-checks Next.js app and signalling server
npm run lint        # ESLint across repository
npm test            # Vitest unit and WebSocket signalling integration tests
npm run build:all   # Production build for Next.js and signalling/
npm run test:e2e    # Real multi-browser Chromium WebRTC P2P and mesh E2E suite
```

---

## Credits

Built by [Rohan Das](https://rohandas28.github.io/).
