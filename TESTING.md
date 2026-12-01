# DropLink Test Plan & Verification Matrix

This document defines the automated test suite and the real-world multi-ISP validation checklist for DropLink.

---

## 1. Automated Verification Suite

### A. Unit & Signalling Integration Tests (`npm test`)
- **`tests/unit/crypto-and-framing.test.ts`**:
  - `IncrementalSha256` correctness against Node.js `crypto.createHash("sha256")` across boundary byte lengths (`0`, `1`, `55`, `56`, `63`, `64`, `65`, `128`, `300,000`) and variable chunk feeds.
  - IEEE 802.3 `crc32` reference vector (`"123456789"` -> `0xcbf43926`).
  - `DLC1` binary chunk framing encode/decode, bit-flip corruption detection, and sub-frame splitting/reassembly for `64 KB` vs `256 KB` `sctpMaxMessageSize`.
  - `SendWindowTracker` chunk ACK accounting, `chunk-nack` high-priority retransmit queue, and resume bitmap merging.
  - `NatAnalyzer` symmetric NAT detection (`symmetric-suspected` vs `cone-or-direct`).
  - Filename sanitization (`../`, Windows reserved chars) and speed/byte formatting.
- **`tests/unit/signalling-room-manager.test.ts`**:
  - Unguessable room IDs & join tokens, constant-time token checks, optional scrypt passwords.
  - Max 2 participants enforcement (`ROOM_FULL`), `SENDER_OFFLINE` enforcement when host drops, reconnect token slot reclamation, and TTL sweeping.
  - `SlidingWindowRateLimiter`, `FailureBackoffTracker`, and HMAC-SHA1 Coturn ephemeral TURN credentials.
- **`tests/integration/signalling-server.test.ts`**:
  - Real `ws` clients against `createSignallingServer`: `/health`, room creation, join, SDP offer relay, 3rd peer rejection, binary payload rejection (code `1003`), authenticated `request-turn`, and `close-room`.

### B. Real Two-Browser WebRTC P2P E2E Tests (`npm run test:e2e`)
Uses Playwright with two isolated Chromium contexts communicating over real `RTCPeerConnection` + `RTCDataChannel` via the DropLink signalling server:
1. Direct P2P multi-MB file transfer, confirming `Direct P2P` / `STUN-assisted P2P` badge (never TURN), OPFS/disk write, and exact matching SHA-256 verification.
2. Password-protected room enforcement (wrong password rejected, valid password admitted) + simultaneous bidirectional transfers (`A -> B` and `B -> A` over one peer connection) with full SHA-256 verification on both files.

---

## 2. Manual Real-World ISP & Large-File Test Plan (Airtel ↔ Tata Play)

Execute these tests between Computer A (Airtel broadband) and Computer B (Tata Play broadband) on Chrome / Edge Windows:

### Connectivity Matrix
| Test Case | Steps | Expected Result |
| --- | --- | --- |
| **1. Direct / STUN P2P** | Connect Airtel PC and Tata Play PC without VPN. | Status reaches `Direct connection established`; badge shows `Direct P2P` or `STUN-assisted P2P`; diagnostics shows valid ICE candidate pair & RTT. |
| **2. Symmetric NAT / Firewall** | Connect behind strict router/mobile hotspot or block UDP on one peer. | Direct attempt times out → ICE restart triggers → escalates to `TURN relay active` (if TURN configured) with amber bandwidth warning banner, OR shows actionable Symmetric NAT failure message if TURN unconfigured. |
| **3. Browser Refresh** | Refresh sender or receiver tab mid-session. | `sessionStorage` reconnect token reclaims slot; WebRTC renegotiates; transfer resumes from missing chunks. |
| **4. Sender / Receiver Disconnect** | Disconnect Wi-Fi for 15–30s or click **End Session**. | Transient drop moves transfers to `Reconnecting` and resumes on reconnect; **End Session** closes room immediately and blocks new joins. |

### Large File & Reliability Matrix
| Test Case | Target File | Expected Result |
| --- | --- | --- |
| **5. Size Scaling** | `100 MB`, `1 GB`, `5 GB`, `20 GB`, `50 GB` (where disk space permits). | Browser Task Manager RAM stays flat (< ~150 MB); speeds display in `MB/s`; final SHA-256 matches `Get-FileHash -Algorithm SHA256` on both computers. |
| **6. Mid-Transfer Wi-Fi Drop (50%)** | Pull Wi-Fi / Ethernet on Airtel PC at ~50% of a 20 GB transfer, wait 20s, reconnect. | Receiver retains partial file on disk + IndexedDB bitmap; upon reconnect, transfer resumes from ~50% without restarting from 0%. |
| **7. Receiver Browser Restart** | Pause or close receiver browser mid-transfer, reopen share link (or new room), accept & grant disk permission. | Prompt detects partial file on disk, verifies committed byte boundary, and resumes remaining chunks. |
| **8. Wrong File on Sender Resume** | During sender file reselection, intentionally pick a different file of same/different size. | DropLink rejects reselection with explicit mismatch error (`fileName` / `size` / `quickFingerprint` mismatch) and refuses to corrupt destination file. |
| **9. Bidirectional Concurrent** | Send 20 GB MKV from A -> B while concurrently sending 5 GB ZIP from B -> A. | Single `RTCPeerConnection` transfers both cleanly with independent Pause/Resume/Cancel controls and independent SHA-256 verification. |
| **10. Insufficient Disk Space** | Receive onto a small USB drive or low-space partition smaller than file size. | Disk write throws `QuotaExceededError`/OS error -> transfer pauses/fails gracefully with clear disk-space message rather than crashing tab. |
