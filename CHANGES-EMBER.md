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

---

## Second pass — fresh eyes (appended 2026-12-15)

Scope: re-read the whole tree as if new (`transfer.js` in full especially the
send pump, `background.js`, `popup.js`/`popup.html`, `transfer.html`,
`manifest.json`, `tests/run-tests.js`, `README.md`, `TURN_SETUP.md`, lib
headers). First-pass F1–F14 were **not** redone; items below are new findings
only. Smallest correct fixes; no redesign, no new features, no layout changes
(G15 restores the styling F11's type change dropped). **No removals this
pass.** No commits, no pushes, no remotes touched, no emulator started.

### Fixes applied (transfer.js unless named)

- **G1 — Remote cancel/decline raced the send pump (corruption).**
  `onFileCancelled()` filtered the item but never set `item.cancelled`, so a
  running pump loop kept sending the cancelled file's bytes — into the
  receiver's next open download slot. Both it and `onFileDeclined()` also set
  `sending = false` unconditionally: declining file 2 while file 1 was
  mid-pump restarted `pumpSendQueue()` and began a **second concurrent loop**
  sending file 1's slices twice. Now `onFileCancelled` sets
  `item.cancelled = true` (the loop checks it every chunk, as the local
  `cancelSend` already did), neither handler touches `sending` (the pump's
  `finally` owns it), and the loop re-checks the connection after its
  buffered-amount wait and before `file-end` (clean "Connection lost" instead
  of a `TypeError` on a just-closed connection).
- **G2 — Clipboard history "Send again" could go to the wrong device.** It
  called `sendClipboardText(item.text)` with no target, falling back to the
  current dropdown/primary connection. It now passes `item.peer`, the
  original recipient (same principle as F8; history's file "Send again…"
  already honoured its peer via F4).
- **G3 — "Send to" dropdown choice was silently reset.** Nothing listened for
  `change` on `#sendToSelect`, and `renderContacts()` (run on every
  hello/connect upsert) restored `sel.value = selectedContact`, undoing a
  manual pick before the next drop. A change listener now sets
  `selectedContact` (and the peer input) so the pick sticks and the chat
  target/highlight agree with it.
- **G4 — Failed camera start leaked the stream.** If `getUserMedia` succeeded
  but `video.play()` rejected, `startScan()`'s catch only alerted:
  `scanStream` stayed set (camera live, video hidden) and every later
  **Scan QR** click returned early forever. The catch now calls `stopScan()`,
  which also detaches `video.srcObject`.
- **G5 — A paused partly-sent file could be overtaken by the next file to
  the same peer.** Offers all go out up front and contacts auto-accept, so a
  second file could already be `accepted` when the first was paused
  mid-stream; any later pump trigger then sent file 2's bytes into file 1's
  receiver slot (receiver appends to its first open download for that peer).
  The pump now never starts a file to a peer that has another queued item
  with `sent > 0` — one byte stream per peer until it finishes, is
  cancelled, or fails. (Behaviour change disclosed: that next file waits
  while the earlier one sits paused; previously it corrupted both.)
- **G6 — Orphaned partials leaked in IndexedDB forever.** `loadPartials()`
  kept only records with `0 < received < size` but never deleted the rest:
  a record whose `file-end` was lost at exactly 100% (or an empty/corrupt/
  meta-less record) held a full copy of the file in IDB indefinitely, and a
  missing `meta` threw and aborted loading the remaining partials. Non-kept
  records are now deleted at load, with a `meta` guard. Trade-off disclosed:
  a cross-session 100% partial now re-sends from 0 on re-offer instead of
  resuming via the F12 cap (same-session resume is unaffected); in exchange
  no full file copies accumulate unseen.
- **G7 — Popup "Open LeoShare" did not focus the window** (`popup.js`).
  Activating a tab in another window leaves that window unfocused, so the
  click looked like a no-op. It now mirrors `background.js`:
  `chrome.windows.update(windowId, { focused: true })`.
- **G8 — `normaliseCode()` threw on non-strings.** `(raw || '').trim()` dies
  for numbers/objects (reachable via malformed remote `from` fields before
  G10). Non-strings now normalise to `''`, which existing callers already
  handle as "no code".
- **G9 — Remote field types could abort a completion.** `onFileEnd` called
  `rec.meta.mime.startsWith(...)` unguarded — a non-string `mime` from a
  buggy/hostile peer threw *after* the blob was built but *before* the
  auto-download, folder registration and history of that block. The four
  preview branches now use a `typeof === 'string'`-guarded `mMime`;
  `onClipboard` likewise only accepts string `text`.
- **G10 — Peer attribution trusted the claimed `from`.** `onHello` created
  contacts from sender-supplied `msg.from`, and clipboard/missed attribution
  preferred it too — any connected peer could plant arbitrary contacts or
  spoof history/missed senders. All three handlers now prefer the
  authenticated connection peer (`c.peer`, the same source `onFileMeta`
  already used) and fall back to `msg.from` only without a connection.
- **G11 — History "Send again…" also launched the multi-send march.**
  `queueFiles()` ended with `if (multi.length > 1) startMultiSend(multi)`
  even when a resend target had won the pick (F4), so a single-file resend
  additionally connected to (and after finishing, disconnected from) every
  ticked contact. The march now starts only when multi was the chosen route.
- **G12 — A failed history/clipboard save aborted receives.** `addHistory`/
  `addClipHistory` awaited `chrome.storage.local.set` unguarded; on quota
  rejection, `onClipboard` threw before ever putting the received text in
  the box. Both saves are now best-effort (`try`/`catch`); the in-memory
  lists still render.
- **G13 — A live send unpaused while offline stayed stuck after reconnect.**
  Resume toggled `paused` off and called the pump (no-op with the peer
  offline); on reconnect only `flushOutbox` ran, which ignores live items.
  The channel-open handler now also calls `pumpSendQueue()`.
- **G14 — Overlapping `advanceMultiSend()` calls could skip a target.** The
  3 s timer, close/open handlers and the pump `finally` can all call it
  concurrently; two calls interleaved across its `await idbGetAll()` could
  both pass the "done" check and `shift()` twice. A reentrancy guard (same
  pattern as `flushingFor`) allows one advance at a time; the timer
  re-triggers within 3 s.
- **G15 — TURN password field lost its dark styling (F11 regression).**
  F11 changed `#turnPass` to `type="password"`, but the stylesheet only
  matched `input[type=text]`, leaving the field with default light browser
  styling in the dark Relay card. The selector now covers
  `input[type=password]` for both the base and `:focus` rules — same
  appearance as every other input, no layout change.
- **G16 — README stale claims (docs).** "Received files download
  automatically" now states contacts auto-accept / others download after
  Accept; the tested-here section gained the test-suite line with the exact
  count below.

### Found, not fixed (mechanism stated)

- **Rapid double right-click sends can lose the first.** The tab listener
  does read-then-remove on `leoSharePendingSend`; a second background write
  landing between the tab's `get` and `remove` is deleted unread. Fixing it
  properly means queueing pending sends (storage array) — larger than this
  pass; the window is milliseconds and needs two right-click sends in that
  instant.
- **Chunks still carry no file id** (first-pass constraint, restated). G5
  keeps the sender-side invariant (one stream per peer) that makes the
  receiver's first-open-download appending sound; parallel same-peer streams
  would still interleave. No code path creates them.
- **`connectionOpenedAt` is still global, not per-peer** (first pass,
  unchanged): the missed-notice heuristic can over-include entries in
  multi-peer use. Cosmetic; left as previously decided.
- **Copy buttons assume clipboard writes succeed.** The popup/transfer
  "Copy code" and clipboard-list "Copy" handlers `await
  navigator.clipboard.writeText` unguarded; a refusal leaves the label
  unchanged with only a console rejection. In practice the click gesture
  makes Chrome grant these writes; noted, not changed.
- **Whole-file hashing/peeking.** `sha256Hex` and previews buffer whole
  files (`arrayBuffer()`, Blob in IDB) — very large files are memory-bound
  by design. Streaming hashes would be a redesign.
- **Folder ZIP entry paths are sender-controlled.** `zip.file(path, blob)`
  trusts `meta.path` (`../` segments rely on the extractor to sanitise);
  the sender is a device the user chose to receive from. Low risk, noted.
- **No recipient selected + several peers live** silently picks the first
  connected peer (`queueFiles` fallback). Retained design; G3 makes the
  explicit-dropdown path stick, which is the reliable way to choose.
- **Legacy schemeless TURN values:** F11's connect-time rejection stands,
  but the Relay card status line can still read "custom TURN (…)" for a
  pre-F11 stored value until re-saved. Display only.
- **First-pass found-not-fixed items stand unchanged** (global
  `connectionOpenedAt` above, primary-only Disconnect, auto-download
  prompts, auto-copied clipboard text, dead `action.onClicked`, demo-relay
  limits, trust model). Not redone here.

### Checked, not defects (this pass)

- Remaining `Math.random()` uses are history/queue/live file ids
  (timestamp + random suffix) — uniqueness tokens, not the pairing
  capability; device codes themselves are `crypto.getRandomValues` (F9).
- No `fetch`/XHR/remote URLs and no remote `<script src>` in app code;
  bundled lib versions match README claims (PeerJS 1.5.4 including the
  `peerjs.com` signalling host inside the lib, JSZip 3.10.1,
  qrcode-generator 1.4.4). Icons re-verified as PNGs at 16/48/128.
- Element ids used by `popup.js` all exist in `popup.html` (new check this
  pass; transfer cross-check re-run clean).
- Local `cancelSend` already set `item.cancelled` correctly — G1 brings
  the remote-cancel path to the same standard; the pump `finally` remains
  the single owner of the `sending` flag (grep: only declaration, comment
  and `finally` assignments remain).
- No credentials in the tree (only Metered's published shared secret and
  `free`/`free`, both documented); custom TURN credentials stay in browser
  storage only.

### Tests (exact results)

Extended `tests/run-tests.js`: 3 new behavioural checks (`normaliseCode`
non-strings, `previewHtml` SVG rejection, `fmtSpeed`) and 15 new labelled
`source:` pins (G1–G15; G16 is docs). Harness unchanged otherwise.

- Baseline (first-pass tree): `node tests/run-tests.js` → **27 passed, 0 failed**.
- After this pass: `node tests/run-tests.js` → **45 passed, 0 failed** (exit 0).
- `node --check` → OK for `background.js`, `popup.js`, `transfer.js`,
  `tests/run-tests.js`, and all four bundled libs (8 files).
- Element-id cross-check (script): used-but-missing ids = **none** in
  `transfer.html` or `popup.html`.
- `manifest.json` parses as JSON; permissions unchanged
  (`storage, notifications, tabs, contextMenus`); version still 1.6.0.
- Headless Chrome (`google-chrome --headless=new --dump-dom` on
  `transfer.html` via `file://`) rendered the edited page with the masked
  password field present; `--load-extension` again produced an empty page
  on this machine (same as first pass), so the extension context did not
  run here.

## Unverified (second pass, plainly)

- **Extension flows in a real browser remain unverified**, including the
  exact races G1/G5/G14 cover (remote cancel mid-pump, decline during
  another file's pump, pause-then-next-file, multi-send advance) — these
  need two live browsers to exercise; pins here are behavioural for pure
  helpers and source-level for DOM/pump wiring, per the existing harness
  precedent. QR camera scan (G4), popup window focus (G7), dropdown
  stickiness (G3), right-click send, folder drop, resume (incl. the G6
  trade-off), and TURN allocates are likewise untested end-to-end.
- No build step exists for this repo; nothing was built or faked. No git
  commands were run against remotes; nothing was committed.
