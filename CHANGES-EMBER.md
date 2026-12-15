# CHANGES-EMBER — perfecting pass (fresh eyes)

Scope: read the whole LeoShare tree as if new (`manifest.json`, `background.js`,
`popup.html`/`popup.js`, `transfer.html`/`transfer.js` in full, the four bundled
libs' relevant paths, `README.md`, `TURN_SETUP.md`). Smallest correct fixes only.
No redesign, no new features, no layout changes. One removal (unused permission,
F13) and one visibility change (masked TURN password, F11), both disclosed below.
No commits, no pushes, no remotes touched, no emulator started.

## Fixes applied

- **F1 — Right-click "Send with LeoShare" never arrived.** Two mechanisms:
  (a) `consumePendingSend()` ran in `initPeer()` *before* the Peer was created, so
  a send addressed to a specific device on a fresh tab hit `connectTo()` with
  `peer === null` and only alerted. It now runs at the end of `initPeer()`, after
  the Peer and its handlers exist (`transfer.js`).
  (b) With the tab already open, the background worker stored the pending send and
  focused the tab, but nothing in the tab ever re-read storage — it waited for a
  reload. A `chrome.storage.onChanged` listener for `leoSharePendingSend` now
  calls `consumePendingSend()` (`transfer.js`, wiring section).
- **F2 — Dropping a folder did nothing.** Chrome reports an empty
  `DataTransfer.files` for a dropped folder; entries exist only on
  `dataTransfer.items` (`webkitGetAsEntry`), which `filesFromDataTransfer()` walks.
  The drop handler guarded on `.files.length`, aborting every folder drop. The
  guard now also accepts file items (`transfer.js`, drop handler).
- **F3 — Remote preview XSS.** `previewHtml()` interpolated sender-supplied
  `preview.data` straight into `<img src="...">`. A crafted `file-meta` like
  `x" onerror="alert(1)` broke out of the attribute in the extension page.
  Image previews now must match the data URLs this app generates
  (`data:image/(jpeg|png|gif|webp);base64,...`) and the attribute is escaped;
  anything else renders nothing (`transfer.js`).
- **F4 — History "Send again…" sent to the wrong device.** `queueFiles()` checked
  the typed/selected inputs before `pendingResendTarget`, and the input almost
  always still held a stale code, so the resend target was ignored (and leaked
  into a later send). The resend target is now captured and cleared first and
  wins for that pick (`transfer.js`).
- **F5 — Multi-send ticks vanished on re-render.** `renderContacts()` rebuilt the
  multi-send list unchecked on every render, and renders happen on every
  `upsertContact` (hello, connect, rename…). Checked codes are now captured
  before rebuild and restored (`transfer.js`).
- **F6 — Declined/cancelled downloads haunted resume.** Decline and
  cancel-download deleted the in-memory partial but not the IndexedDB
  `partials` record, so the ghost reloads as "resumable" on every start. Both
  paths now `partialDelete(id)` best-effort, matching the complete path
  (`transfer.js`).
- **F7 — A peer that was offline poisoned all later connects to it.** On
  `peer-unavailable`, the half-open DataConnection stayed in `conns` forever, so
  `connectTo()` forever answered "Already connecting…" until a tab reload. The
  handler now also deletes the stale connection and resets the buttons. It
  parses the target code from bundled PeerJS 1.5.4's
  `Could not connect to peer leo-…` message (verified in `lib/peerjs.min.js`)
  instead of always blaming `lastConnectAttempt`, which misattributes under
  concurrent connects (`transfer.js`).
- **F8 — Chat could silently go to the wrong device.** `sendText()` fell back to
  the primary connection when the selected contact was not connected. With a
  contact selected it now only ever sends to that contact (and alerts if they
  are not open) (`transfer.js`).
- **F9 — Device codes were predictable, and popup/tab could disagree.**
  `makeId()` used `Math.random()` in both `transfer.js` and `popup.js`; it now
  uses `crypto.getRandomValues` with rejection sampling (same charset/length).
  `getMyId()` in both files also re-reads storage after writing, so a popup and
  tab generating an id at the same first-run moment converge on the stored
  value instead of displaying one code while registering under another.
- **F10 — Pasted codes were brittle.** `normaliseCode()` turned a pasted QR
  payload (`leoshare://leo-xxxxxx`) into `leo-leoshare://...`. It now extracts
  the code substring (hyphenated match preferred, so `leoshare` itself is not
  matched), accepts `leoabc123` without the hyphen, and keeps all previous
  behaviours (bare 6 chars, spaces, case). `waitForOpen()` and `flushOutbox()`
  also normalise their `code` argument now (`transfer.js`).
- **F11 — TURN credential shown in plain text; invalid TURN silently accepted.**
  The Relay card password was `type="text"` — now `type="password"`
  (`transfer.html`). Saving, and loading a previously saved value, now require
  a `turn:`/`turns:`/`stun:` scheme; a schemeless saved URL is ignored with a
  log line instead of being handed to `RTCPeerConnection` (`transfer.js`).
- **F12 — Small correctness items.**
  Resume: a `resumeFrom` at/over the file size (all bytes already received,
  `file-end` lost) re-sent the whole file into the receiver's existing partial;
  it is now capped at the file size so only `file-end` is sent. Speed display
  no longer counts resumed bytes as this-session throughput
  (`onFileAccepted`/`pumpSendQueue`). Double-clicking **Scan QR** leaked a
  second camera stream; `startScan()` now returns while scanning. The
  **Send queued now** button only flushed the primary peer; it now flushes
  every open peer. The `unavailable-id` retry now destroys the old Peer before
  re-initialising instead of leaking it (`transfer.js`).
- **F13 — Unused `downloads` permission removed (disclosed removal).**
  Nothing calls `chrome.downloads` (grep: no hits); received files download via
  anchor clicks, which need no permission. Removed from `manifest.json`.
  No feature used it, so no behaviour changes.
- **F14 — Stale version text.** Footer said v1.5 while the manifest is 1.6.0
  (`transfer.html`); header comments said v1.2 (`transfer.js`, `background.js`);
  README claimed "Manifest is v1.2.0" and still described per-contact
  auto-accept as current after v1.3 removed it (`README.md`, three spots).

## Found, not fixed (mechanism stated)

- **No live browser verification of the real flows** — see "Unverified" below.
  The two-browser connect/send/resume/QR-camera flows have not been run.
- **`getMyId()` race narrowed, not eliminated.** `chrome.storage` has no
  compare-and-swap, so a popup and tab writing in the same instant can still
  interleave; the post-write re-read makes divergence require the writes to
  land inside the re-read window, and the displayed code then matches storage.
- **F7 attribution depends on PeerJS message text.** If `lib/peerjs.min.js` is
  upgraded and the `Could not connect to peer …` wording changes, the parse
  misses and the handler falls back to the previous `lastConnectAttempt`
  behaviour (the stale-connection cleanup still runs for that fallback code).
- **Chunks carry no file id.** The receiver assumes one active download per
  peer; this holds today because the sender serialises all sends through one
  global pump (`sending` flag). Parallel same-peer streams would interleave
  corruptly — no current code path creates them, so this is a stated
  constraint, not a silent fix.
- **`connectionOpenedAt` is global, not per-peer.** The missed-notice heuristic
  in `flushOutbox()` compares queue time against the last channel-open of *any*
  peer, so in multi-peer use it can over-include items in the missed list.
  Cosmetic (extra list entries); left alone to keep this pass small.
- **Disconnect closes only the primary (most recent) connection.** Multi-peer
  sessions keep other peers connected; the primary switches in the close
  handler. Behaviour retained as designed.
- **Received folders auto-download every file**, which can trip Chrome's
  multiple-download prompt on large folders; the folder ZIP button is the
  bulk path. Retained.
- **Received clipboard text is auto-copied** to the local clipboard
  (best-effort, wrapped in try/catch). Retained as designed; the Copy button
  is the fallback where the write is refused.
- **`chrome.action.onClicked` in `background.js` is dead code** while
  `default_popup` is set (clicks open the popup, whose Open button works).
  Harmless; left in place.
- **Demo TURN relays may still refuse allocations** (documented in README and
  `TURN_SETUP.md`). Not fixable in code here; the Relay card + own-TURN routes
  remain the durable path. F11 only stops *malformed* custom URLs from being
  handed to WebRTC.
- **Trust model restated:** knowing a device code is the pairing capability —
  any peer that connects can offer files (prompted unless it is a contact or
  auto-accept is on), chat, and clipboard text. F3/F9 reduce forgery surface;
  they do not change this model.

## Checked, not defects

- Bundled PeerJS 1.5.4 (Binary serialisation) reassembles chunks and delivers
  `Uint8Array` to `onData`; the `onChunk` byte handling is correct for that.
  A `Blob` never reaches it (sends are `ArrayBuffer`, packed as binary).
- Every element id used in `transfer.js`/`popup.js` exists in the HTML
  (verified by script; also pinned in tests).
- Icons are valid PNGs at the declared 16/48/128 sizes; manifest JSON parses;
  all script `src`s are local files that exist. No credentials in the tree
  (the TURN secret in code is Metered's published shared value, documented
  in `transfer.js`; custom TURN credentials live only in browser storage).

## Tests (exact results)

No test harness existed. Added `tests/run-tests.js` (Node, zero dependencies;
run `node tests/run-tests.js` from this folder). It loads `transfer.js` and
`popup.js` in a `vm` with DOM/`chrome.*` stubs and pins the pure-helper fixes
behaviourally (`normaliseCode`, `fmtBytes`, `escapeHtml`, `previewHtml`
allowlist/escaping, `makeId` format/uniqueness); DOM-wiring fixes that cannot
execute without a browser are pinned with labelled source-level checks.

- `node tests/run-tests.js` → **27 passed, 0 failed** (exit 0). First run was
  24 passed / 3 failed, which caught a real bug in the F10 fix (the regex
  matched `leoshare` inside QR payloads → `leo-share`); fixed and re-run green.
- `node --check` → OK for `background.js`, `popup.js`, `transfer.js`,
  `tests/run-tests.js`, and all four bundled libs (8 files).
- Element-id cross-check (script): used-but-missing ids = **none** in
  `transfer.html` or `popup.html`.
- `manifest.json` parses as JSON; permissions now
  `storage, notifications, tabs, contextMenus`.

## Unverified (plainly)

- **Extension flows in a real browser are unverified.** Headless Chrome 158 on
  this machine rendered `transfer.html` from `file://` (DOM, masked password
  field, and v1.6 footer present), but `--load-extension` produced an empty
  page in headless mode, so the extension context never ran here. Connecting
  two browsers, file/folder transfer, resume, multi-send, QR camera scan,
  right-click send (F1), and folder drag-drop (F2) in live Chrome remain
  **untested end-to-end** — install on two browsers and try them, per README.
- TURN behaviour against the demo relays and any custom relay is likewise
  untested here (no live allocate was attempted).
- No build step exists for this repo; nothing was built or faked. No git
  commands were run against remotes; nothing was committed.
