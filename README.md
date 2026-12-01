# DropLink

> **Send files. Not uploads.**  
> Private peer-to-peer large file transfers (20 GB, 50 GB, 100 GB+) over encrypted WebRTC DataChannels. Zero cloud storage.

DropLink is built for two peers on separate residential broadband connections (such as Airtel Fiber and Tata Play Fiber) who need to send massive files directly between computers without uploading to OneDrive, Google Drive, or Dropbox, and without configuring router port forwarding or owning a custom domain.

---

## 1. Architecture Overview

DropLink strictly separates lightweight room coordination from high-throughput peer-to-peer file transport:

1. **Next.js App Router Frontend (`src/`)**
   - **WebSocket Signalling Client (`src/lib/signalling/client.ts`)**: Connects to the signalling server with exponential-backoff reconnection and keepalive heartbeats.
   - **ICE & NAT Manager (`src/lib/webrtc/ice-config.ts`, `connection-manager.ts`)**: Implements WebRTC **Perfect Negotiation**, trickle ICE, automatic STUN preflight Symmetric-NAT detection, ICE restarts, and staged TURN relay fallback.
   - **Stats & Diagnostics (`src/lib/webrtc/stats-monitor.ts`)**: Reads `RTCPeerConnection.getStats()` to distinguish **Direct P2P**, **STUN-assisted P2P**, and **TURN relay** paths, measure RTT, and monitor relay bandwidth.
   - **Binary Framing & Integrity (`src/lib/protocol/binary-frame.ts`, `src/lib/crypto/sha256.ts`)**: Packages file slices into compact `DLC1` binary frames with IEEE CRC32 checksums (plus optional per-chunk SHA-256) and verifies whole-file SHA-256 incrementally in a dedicated Web Worker (`src/workers/sha256.worker.ts`) with constant ~4 MB RAM usage.
   - **Chunk Transfer & Backpressure Engine (`src/lib/transfer/chunk-engine.ts`, `transfer-manager.ts`)**: Uses `File.slice()`, `RTCDataChannel.bufferedAmount` / `bufferedAmountLowThreshold`, and receiver-acknowledged sliding windows to saturate 300 Mbps+ links without memory bloat. Supports simultaneous bidirectional transfers over one `RTCPeerConnection`.
   - **3-Tier Disk Writer & Persistent Resume (`src/lib/storage/`)**:
     - **Tier 1 (Chrome / Edge Desktop)**: File System Access API (`showSaveFilePicker`) streams directly to the destination file on disk; `FileSystemFileHandle` and chunk bitmaps persist in IndexedDB (`droplink_transfers_v1`).
     - **Tier 2 (Firefox / Fallback)**: Origin Private File System (OPFS) via Dedicated Worker (`createSyncAccessHandle`) streams crash-safely to disk outside JS RAM.
     - **Tier 3 (< 256 MB Restricted Contexts)**: Bounded memory fallback only when disk streaming is unavailable; files > 256 MB are blocked safely rather than risking browser OOM crashes.

2. **Lightweight Node.js WebSocket Signalling Server (`signalling/`)**
   - Pure in-memory room management (no database required) with automatic idle/max-age/offline-grace expiration.
   - Cryptographically random room IDs and 192-bit join tokens (stored hashed, checked in constant time), optional scrypt-hashed session passwords, configurable room capacity (2 to 10 participants, expandable live by the host), and reconnect tokens for seamless browser refreshes or network blips.
   - Enforces sliding-window rate limits, auth failure backoff, strict Zod message schemas, 64 KB max WebSocket frame payload, and **hard rejection of binary frames** so file contents never pass through the server.
   - Issues short-lived HMAC-SHA1 TURN REST credentials when TURN is configured (`request-turn` over WS or `/api/turn-credentials` in Next.js).

---

## 2. Local Development Setup

### Prerequisites
- Node.js 20+ (tested on Node 24)
- npm 10+

### Steps
1. Install frontend and signalling dependencies:
   ```bash
   npm install
   npm --prefix signalling install
   ```
2. Create local environment file:
   ```bash
   cp .env.example .env.local
   ```
   (On Windows PowerShell: `Copy-Item .env.example .env.local`)
3. Start both the Next.js frontend (`http://localhost:3000`) and WebSocket signalling server (`ws://localhost:8080`):
   ```bash
   npm run dev
   ```
4. Open `http://localhost:3000` in two browser windows/profiles, stage a file, click **Create Transfer**, and open the generated `#t=` link in the second window.

---

## 3. Environment Variables

See `.env.example` for full documentation. Key variables:

| Variable | Scope | Description |
| --- | --- | --- |
| `NEXT_PUBLIC_SIGNALLING_URL` | Frontend | WebSocket URL of signalling server (`ws://localhost:8080` locally, `wss://...` in production). |
| `NEXT_PUBLIC_STUN_URLS` | Frontend | Comma-separated STUN URLs (default Google + Cloudflare STUN pool). |
| `TURN_URLS` | Server-only | Comma-separated `turn:` / `turns:` URLs (UDP, TCP, TLS). |
| `TURN_SHARED_SECRET` | Server-only | Coturn `--static-auth-secret` for generating time-limited HMAC-SHA1 credentials. **Never prefix with `NEXT_PUBLIC_`.** |
| `TURN_CREDENTIAL_TTL_SECONDS` | Server-only | Validity window for ephemeral TURN credentials (default `3600`). |
| `TURN_STATIC_USERNAME` / `TURN_STATIC_CREDENTIAL` | Server-only | Optional server-side credentials for managed providers that do not use Coturn HMAC secrets. |
| `PORT` / `SIGNALLING_PORT` | Signalling | Listening port (`PORT` takes precedence, default `8080`, binds `0.0.0.0`). |
| `ALLOWED_ORIGINS` | Signalling | Comma-separated allowed browser origins in production (supports wildcards like `https://your-app-*.vercel.app`). |
| `ROOM_IDLE_TTL_MS` | Signalling | Idle room expiry in ms (default `1800000` = 30 min). |
| `SENDER_RECONNECT_GRACE_MS` | Signalling | Grace period for reconnects after network drop (default `120000` = 2 min). |

> **Security Note:** Never expose permanent TURN secrets or credentials in `NEXT_PUBLIC_*` environment variables. DropLink generates short-lived TURN credentials strictly server-side via `/api/turn-credentials` and the authenticated `request-turn` WebSocket flow.

---

## 4. Production Deployment (No Custom Domain Required)

### A. Deploy the Signalling Server (`signalling/`)
Deploy `signalling/` to any Node host with persistent WebSocket support (Render, Railway, Fly.io, or a VPS):

- **Root Directory**: `signalling`
- **Build Command**: `npm install && npm run build`
- **Start Command**: `npm start`
- **Health Check Path**: `/health` (`GET` / `HEAD`)
- **Environment Variables**:
  - `ALLOWED_ORIGINS=https://<your-vercel-project>.vercel.app,https://<your-vercel-project>-*.vercel.app`
  - Optional: `TURN_URLS`, `TURN_SHARED_SECRET`, `TURN_CREDENTIAL_TTL_SECONDS=3600`

You will receive a default HTTPS/WSS endpoint such as `wss://droplink-signal.onrender.com` with no custom domain required.

### B. Deploy the Frontend on Vercel
Import the repository root on Vercel:

- **Framework Preset**: Next.js (Root Directory `.`)
- **Build Command**: `npm run build`
- **Environment Variables**:
  - `NEXT_PUBLIC_SIGNALLING_URL=wss://droplink-signal.onrender.com`
  - `NEXT_PUBLIC_STUN_URLS=stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302,stun:stun.cloudflare.com:3478`
  - Optional server-only TURN vars (`TURN_URLS`, `TURN_SHARED_SECRET`) if you prefer issuing TURN credentials from Vercel instead of the signalling server.

---

## 5. STUN & TURN Configuration (Airtel ↔ Tata Play Notes)

- **STUN First**: DropLink always attempts direct host-to-host and STUN-assisted P2P first, including IPv6 candidates when both ISPs provide dual-stack IPv6 (very common on Airtel Fiber and Tata Play Fiber).
- **Why TURN Matters**: If either residential router or ISP CGNAT enforces **Symmetric NAT** (different external port mappings per destination) or blocks UDP, direct STUN hole-punching will fail. DropLink detects suspected Symmetric NAT in its preflight diagnostics and escalates:
  1. Direct STUN handshake (12s)
  2. Automatic ICE restart (10s)
  3. TURN relay fallback (only if configured and allowed)
- **Coturn Example (`/etc/turnserver.conf`)**:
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
  Configure `TURN_URLS` with UDP, TCP, and TLS transports:
  `turn:host:3478?transport=udp,turn:host:3478?transport=tcp,turns:host:5349?transport=tcp`
- **Cost Warning**: Never route routine 20 GB+ transfers over a metered TURN relay unintentionally. DropLink displays an explicit amber warning banner whenever `TURN relay` is active.

---

## 6. Browser Compatibility & Known Limitations

| Browser | File Receive Method | Resume Across Browser Restart | 20 GB – 100 GB+ Support |
| --- | --- | --- | --- |
| **Google Chrome (Windows/macOS/Linux)** | Direct File System Access API (`showSaveFilePicker`) | Yes (persists `FileSystemFileHandle` + bitmap in IndexedDB; 1-click permission grant on resume) | Yes (limited only by local disk free space) |
| **Microsoft Edge (Windows)** | Direct File System Access API (`showSaveFilePicker`) | Yes | Yes (limited only by local disk free space) |
| **Mozilla Firefox** | OPFS Worker (`createSyncAccessHandle`) | Yes (crash-safe disk staging; exports file on completion) | Subject to Firefox OPFS origin storage quota |
| **Private / Incognito Windows** | Memory fallback only (capped at 256 MB) | No | Files > 256 MB blocked safely to prevent OOM |

---

## 7. Troubleshooting

- **Stuck on "Establishing direct connection" or "Failed"**:
  Expand **Connection Diagnostics** and check `NAT Detection`. If `Symmetric NAT Suspected`, temporarily disable VPNs/corporate firewalls on both PCs, verify IPv6 is enabled on your router, or configure a TURN server.
- **Slow speeds (< 10 MB/s on 300 Mbps fiber)**:
  Open **Connection Diagnostics** → switch Flow Control Mode to **Max Throughput (300+ Mbps)** and test `512 KB` chunk size. Ensure neither peer is on `TURN relay` (which bottlenecks at the relay server's bandwidth) and neither laptop is on weak 2.4 GHz Wi-Fi.
- **Resume asks to reselect file on sender**:
  Browsers do not persist raw read handles to arbitrary local files across full page reloads for security. Reselect the exact original file; DropLink validates file name, size, timestamp, and quick fingerprint before resuming from missing chunks.

---

## 8. Running Automated Tests

```bash
npm run typecheck
npm run lint
npm test          # Unit + WebSocket signalling server integration tests
npm run test:e2e  # Real two-browser Chromium WebRTC P2P E2E tests
```

---

## 9. Developer Credits & Links

Personal attribution and footer links are centralized in `src/lib/config/branding.ts` (`DEVELOPER_BRANDING`) for one-line updates (`Portfolio`, `GitHub`, `YouTube`, `Website`).

**Built by Rohan Das**
