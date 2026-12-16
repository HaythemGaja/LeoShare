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

---

## Third pass — targeted (appended 2026-12-15)

Scope: themes only — clean-checkout buildability, README accuracy, security
(file-transfer path traversal, pairing/auth, exported components).
Passes 1–2 (F1–F14, G1–G16) were read and not redone. Evidence before every
fix (fresh-copy runs, a bundled-JSZip probe, and a vm probe of the receiver
trust path); smallest fixes; no redesign, no new features, no layout
changes. **No removals.** Disclosed behaviour changes: a brand-new inbound
device now prompts on its first file and becomes a contact only when the
user taps Accept (before: connecting/hello silently made it a contact
whose files auto-accepted); clipboard text from a non-contact no longer
auto-copies to the OS clipboard (still in the box/history, Copy button
unchanged); ZIP entry paths and download names are sanitised (traversal
segments and leading dots dropped; legitimate names unchanged); chunks
beyond the declared file size are dropped (honest senders never exceed
it). No commits, no pushes, no remotes touched, no emulator started.

### Fixes applied (transfer.js unless named)

- **H1 — An inbound peer could silently become a trusted contact.**
  The connection-open handler and `onHello` both called
  `upsertContact(c.peer, …)` for *any* connected peer, and `onFileMeta`
  auto-accepts files from contacts. Pre-fix vm probe (facts, Auto-accept
  checkbox off): inbound hello → contact exists; same peer's first
  file-meta → `accepted: true` (auto-download on completion); its
  clipboard push → OS clipboard overwritten. So anyone who ever learned
  the code gained permanent auto-accept trust by merely connecting —
  including a peer the user had explicitly Removed (reconnect re-added
  them). Fix: `attachConn(c, outbound)` marks user-started connections
  (`connectTo` passes `true`; a user-initiated duplicate upgrades an
  inbound-kept connection); open/hello now upsert only when
  `isEstablishedPeer(c)` (outbound-started or existing contact),
  otherwise they just log. Tapping **Accept** on that peer's first file
  calls `upsertContact` — the explicit tap is the trust decision.
  Received clipboard text auto-copies to the OS clipboard only from an
  established peer; from a new device it stays in the box/history.
  Outbound flow unchanged (probe: outbound open still adds the contact).
- **H2 — Sender-controlled paths reached ZIP entries and download names
  verbatim.** Probe with the bundled JSZip in Node: entry names
  `../../evil.txt`, `/abs.txt`, `Photos/../../evil2.txt` were preserved
  exactly in the generated archive. (This machine's `unzip` strips `../`
  with warnings — observed — but the archive handed to the user carried
  the payload for whatever extractor they use.) New pure helpers
  `safeEntryPath()` (drop empty/`.`/`..`/drive segments, `\` → `/`) and
  `safeDownloadName()` (single basename, control chars replaced, leading
  dots and trailing dots/spaces stripped) are now applied at all five
  sinks: ZIP entry creation, folder ZIP download name, received-file
  auto-download, received "Save again", and history "Save again".
  Displayed names/paths are unchanged.
- **H3 — Receiver stored chunks beyond the declared file size.**
  Pre-fix probe: declared size 100, two 150-byte chunks → `received`
  300, all buffered toward the blob and IndexedDB partial. `onChunk`
  now caps stored bytes at the offered size (and drops chunks entirely
  when the offered size is not a finite non-negative number). Honest
  pumps slice exactly the file (resume capped since F12), so no
  legitimate transfer changes.
- **H4 — README/UI accuracy (docs + one hint string).** (a) "There is
  no Chrome/Chromium on this VM" was stale: Chrome 158 is present,
  headless `--dump-dom` on `transfer.html` rendered this pass, while
  `--load-extension` still leaves no LeoShare entry in a fresh profile
  (consistent with passes 1–2). Section rewritten accordingly.
  (b) Test count 45 → 54 with description of the new pins; element-id
  claim now covers `popup.html` too. (c) v1.3 contacts sentence and a
  new Privacy bullet state the H1 pairing model (code = pairing secret;
  new-device files prompt until Accept/Add). (d) TURN staticauth
  credential wording said "computed fresh on every connect" in README
  and the Relay card hint; they are computed in `buildIceServers()` once
  per tab load — both reworded to "tab load".

### Found, not fixed (mechanism stated)

- **The device code is still the only credential.** 31^6 ≈ 8.9×10^8
  possibilities (~29.7 bits), codes are random (F9), not human-chosen.
  Anyone holding the code can still connect inbound and offer files,
  chat, and clipboard-to-box text — H1 removes the silent trust gain
  (no auto-contact, no auto-accept, no clipboard overwrite), but there
  is no per-connection confirmation prompt and PeerJS cloud signalling
  is unauthenticated by design; adding either is a redesign/new
  feature, out of scope. Code squatting on the public registry can
  force a victim tab to rotate codes (the `unavailable-id` path,
  F12, handles it). Lengthening codes would break stored contacts/QRs.
- **`file-accept`/`file-decline`/`file-cancel` dispatch is not bound to
  the sending connection's peer** (`onData` ignores `c` for these;
  `onFileEnd` likewise does not check `rec.fromPeer`). A third-party
  peer would need the transfer id — timestamp plus 6 base-36 chars,
  sent only to the intended recipient — so spraying guesses over a
  data channel is not practical; the intended recipient spoofing its
  own accept only harms itself (the sender keeps its original file).
  Defence-in-depth only; left alone.
- **H3 bounds overrun against the declared size only.** The declared
  size is itself sender-chosen, so a peer offering a huge file and
  actually streaming that much is still memory/IDB-bound by the
  whole-file design (pass 2 note stands). Streaming hashes/storage
  would be a redesign.
- **Staticauth credentials live for the tab's lifetime.** A tab left
  open past 24 h keeps an expired staticauth username until reload
  (custom TURN and freeturn unaffected; nothing rebuilds the Peer).
  Reloading the tab is the existing remedy (footer already says so).
- **`background.js` `chrome.runtime.onMessage` does not check the
  sender.** Unreachable by outsiders: the manifest has no
  `externally_connectable`, so only this extension's own pages can
  message it (see Checked). Left as defence-in-depth only.
- **Pass 1–2 found-not-fixed items stand unchanged** (chunk framing
  assumes one stream per peer — H3 caps bytes per record but does not
  add file ids; global `connectionOpenedAt`; primary-only Disconnect;
  auto-download multiple-download prompts; dead `action.onClicked`;
  demo-relay limits; narrowed `getMyId()` race; double right-click
  pending-send race). Not redone here.

### Checked, not defects (this pass)

- **Clean checkout:** fresh copy → `node tests/run-tests.js` green
  before and after fixes; `node --check` OK for `background.js`,
  `popup.js`, `transfer.js`, `tests/run-tests.js` and all four libs
  (8 files); `manifest.json` parses (MV3, v1.6.0; keys: action,
  background, description, icons, manifest_version, name,
  permissions, version); a reference script confirmed every manifest-,
  HTML- and `getURL()`-referenced file exists and no app JS contains
  absolute home/`file://` paths; `.gitignore` excludes only packaged
  outputs and secret files; no `.pem`/`.key`/keystore/`.env` files and
  no private-key strings in the tree (only Metered's published shared
  secret and `free`/`free`, both documented); icons are PNGs at
  16/48/128. No build step exists (unpacked extension) — nothing was
  built or faked.
- **Exported components (MV3 equivalent):** manifest declares no
  `externally_connectable`, `web_accessible_resources`,
  `content_scripts`, `host_permissions`, `sandbox`, or CSP override —
  pages are not web-accessible, nothing is injected into web pages,
  and the MV3 default CSP applies. Pinned by a new test. Permissions
  (`storage`, `notifications`, `tabs`, `contextMenus`) are each used;
  `tabs` is exercised only for the extension's own tab and the
  explicit "Send current tab URL" click.
- **Sinks re-audited:** every `innerHTML` interpolation of remote data
  is escaped (F3 allowlist + pass-2 SVG rejection stand); remaining
  interpolations are browser enums (ICE state) or locally generated
  `blob:`/QR-image URLs. No `eval`/`Function`/`document.write`/
  `insertAdjacentHTML` in app code (grep). Clipboard "Open link" is
  gated to `https?://` (unchanged). Chat renders via `textContent`.
- **README/TURN_SETUP claims verified:** 16 KB chunks (`CHUNK`),
  history 200 / clipboard 20 caps, ~1,500-char previews, QR payload
  format and scan regex, 20 s wait-for-open, freeturn/staticauth
  server URLs and credentials in code, `0.peerjs.com` signalling host
  inside the lib, in-file lib versions PeerJS `1.5.4` (string in lib),
  JSZip v3.10.1 and qrcode-generator 1.4.4 (headers). Both Metered
  URLs in `TURN_SETUP.md` returned HTTP 200 today. Route C's coturn
  user service is `active` + `enabled` on this box (`systemctl --user`;
  its config/password were not read). `lib/jsqr.js` carries no version
  string, so the README's "jsQR 1.4.0" claim could not be verified
  from the file; left unchanged.

### Tests (exact results)

Extended `tests/run-tests.js` (harness gained an async checker and a
second, rich-stub loader whose elements/handlers/clipboard writes are
observable): 9 new checks — `safeEntryPath` and `safeDownloadName`
behaviour, manifest-no-exposure pin, sanitised-sinks source pin, and 5
behavioural pins (inbound hello creates no contact; first inbound file
prompts and its Accept tap accepts + adds the contact; outbound connect
still adds the contact; clipboard auto-copy gated both ways; chunk cap
at declared size). Pre-fix evidence probes live outside the tree
(`/tmp/leoshare_probe.js`, `/tmp/leoshare_zipprobe.js`); the same
scenarios are now committed checks.

- Baseline (pass-2 tree, fresh copy): **45 passed, 0 failed**.
- After this pass: `node tests/run-tests.js` → **54 passed, 0 failed**
  (exit 0, ~0.2 s), in the tree and in a fresh copy.
- `node --check` → OK (8 files, above). Reference-existence script →
  all referenced files exist. Headless Chrome 158 `--dump-dom` on
  `transfer.html` via `file://` rendered the page (masked TURN field
  present); `--load-extension` into a throwaway profile left no
  LeoShare entry in its Preferences.

## Unverified (third pass, plainly)

- **Extension flows in a real browser remain unverified**, including
  H1 end-to-end (the `_lsOutbound` expando on a real PeerJS
  DataConnection, the simultaneous inbound+outbound upgrade path, and
  Accept-to-add in live Chrome) — pins here are vm-behavioural for the
  trust/chunk logic and source-level for the sinks. Pass 1–2 items
  (live transfer/resume/multi-send/QR camera/right-click/TURN
  allocates, G1/G5/G14 races) likewise remain untested end-to-end.
- No build step exists for this repo; nothing was built or faked. No git
  commands were run against remotes; nothing was committed.

---

## Fourth pass — performance & accessibility (appended 2026-12-15)

Scope: **new theme only** — measurable performance waste and unreachable /
unnamed controls. Passes 1–3 (F1–F14, G1–G16, H1–H4) were read and not
redone. Every fix below has a pre-fix measurement (temporary probe scripts
in a workspace scratch folder, removed after use; quoted inline) or an audit
count. Smallest correct changes; no redesign, no new features, no layout or
content changes (accessible names use `aria-label`, so nothing visible
moves). **No removals.** Disclosed behaviour changes: progress bars/text now
paint at most 5×/s instead of per chunk (final 100% always paints; the bar's
existing .2 s CSS transition keeps it looking continuous); QR scanning
decodes at ≤640 px on the long side and pauses while the tab is hidden;
partial-download saves changed storage format (IndexedDB v3, below) with
v2 records still loading; the activity log and chat list keep only their
last 200 entries in the DOM. No commits, no pushes, no remotes touched, no
emulator started.

### Fixes applied

- **I1 — Progress painted on every 16 KB chunk (sender + receiver).**
  Probe (Node vm, receiver `onChunk`): a 10 MB file in 16 KB chunks caused
  **640 bar-width writes + 640 percent-text writes** — each a layout-forcing
  DOM write, on top of the bar's CSS width transition restarting per chunk.
  Both `pumpSendQueue()` and `onChunk()` now paint through
  `paintProgress()`, throttled to 200 ms (the 100% paint always runs).
  Post-fix pins: ≤2 writes over 640 pump-style calls and ≤2 over 100 real
  `onChunk` calls. The pump's per-chunk `arrayBuffer()` read and `send()`
  are unchanged (see Found-not-fixed on chunk size).
- **I2 — Partial-download saves rewrote the whole file every megabyte.**
  `savePartial()` put `{chunks: rec.chunks, …}` — the entire accumulated
  byte array — on every 1 MB, so total bytes written to IndexedDB grow
  quadratically: **5,050 MB written for a 100 MB download** (125,250 MB for
  500 MB), each put also structured-cloning the growing array on the main
  thread (Node proxy: cloning at each save for a 32 MB file moved 528 MB
  in 579 ms). Bytes now append: DB bumped to v3 with a `partialChunks`
  store (compound key `[id, seq]`, index `byId`); each save writes one new
  batch record holding only the not-yet-persisted chunks, and the
  `partials` meta record carries counts only (`chunksSaved`/
  `batchesSaved`). `loadPartials()` recomputes `received` from the batches
  actually present (filtered to `seq < batchesSaved`), so a crash between
  a batch put and its meta put resumes from bytes on disk, never from a
  count that overstates them. Legacy v2 records with inline `chunks` still
  load; their first new save re-persists all chunks as batch 0
  (`persistedChunks: 0`), so the format switch loses nothing. The save
  end-index is captured before the `await`, so chunks arriving mid-save
  are never claimed persisted (they ride the next save; concurrent saves
  reuse a seq with a superset slice, which overwrites harmlessly).
  `partialDelete()` now deletes meta + batches (all existing call sites —
  complete, decline, cancel-download, load cleanup — already treated it
  best-effort). Post-fix pin over a fake IDB: 3 MB fed → exactly 3 MB
  persisted across 3 batch records, meta record has no `chunks` field,
  reload round-trips `received`.
- **I3 — Activity log and chat list grew without bound.** `log()` appended
  a div per distinct line and never removed any (probe: 1,000 distinct
  lines → 1,000 DOM children), and its dedup map kept every distinct
  message forever; `addMessage()` had the same unbounded append. Both
  panels now cap at 200 children (oldest removed), and `lastLogAt` entries
  older than the 10 s dedup window are pruned once the map passes 1,000.
  Pins: 300 log lines → ≤200 children with the newest present; 250 chat
  messages → ≤200.
- **I4 — Three libraries parsed on every tab open, used only on demand.**
  `transfer.html` eagerly loaded jsQR (256,885 B; Node vm parse+exec
  median 7.7 ms), JSZip (97,630 B; 1.3 ms) and qrcode-generator (20,730 B;
  0.1 ms) — 375,245 B combined — although they are referenced only by
  Scan QR, folder-ZIP download, and Show QR respectively. Those three
  script tags are gone (PeerJS stays eager); `ensureLib(src)` injects the
  local script on first use and caches the promise per src. `showQr()`
  became async (its existing try/catch now also covers load failure),
  `startScan()` awaits jsQR before touching the camera, and the ZIP
  handler awaits JSZip inside its existing try. The generated QR `<img>`
  also gains an alt (`LeoShare QR code for <code>`; the lib emits none
  when no alt argument is passed, so it is set after insertion). Pin:
  `ensureLib` injects exactly one script element per src and returns the
  cached promise.
- **I5 — QR scan decoded full camera frames, even in a hidden tab.**
  Each 300 ms tick copied `videoWidth×videoHeight` into a canvas and ran
  jsQR over all of it (1280×720 = 921,600 px / 3.7 MB per tick; 1920×1080
  = 2,073,600 px). Frames now scale to ≤640 px on the long side
  (230,400 px — 4×/9× fewer pixels), the canvas context requests
  `willReadFrequently` (avoids the GPU-readback stall on `getImageData`),
  and ticks are skipped while `document.hidden`. Trade-off disclosed in
  scope: a very small/distant QR may decode less reliably at 640 px; the
  typed-code path is unchanged.
- **I6 — Queue render read the whole outbox twice.** `renderOutbox()`
  fetched all records, then `syncOutboxCount()` fetched them all again
  just to count queued rows. `syncOutboxCount(preloaded)` now accepts the
  already-fetched array.
- **I7 — Twelve visible controls had no accessible name.** Audit of
  `transfer.html`: `displayName`, `peerInput`, `newContactCode`,
  `newContactName`, `turnUrl`, `turnUser`, `turnPass`, `clipText`,
  `historySearch`, `msgInput` were placeholder-only, `sendToSelect` had a
  `<label>` with no `for`, and `historyFilter` had no label at all. Each
  now has an `aria-label` drawn from its placeholder/purpose (no visible
  layout change), and the Send-to label gained `for="sendToSelect"`. The
  two `display:none` file inputs are exempt — they are not exposed to
  assistive tech and are operated by labelled buttons. Pin parses both
  HTML files and requires every visible input/select/textarea to be
  labelled (aria-label, `label[for]`, or wrapping label — the auto-accept
  checkbox).
- **I8 — State changes were silent to screen readers.** Zero `aria-live`
  regions existed: `setStatus()` connect-state changes, incoming chat
  (`#messages`), and the popup's "Code copied ✓" feedback were never
  announced. `statusText` and `#messages` are now `aria-live="polite"`,
  the popup `#status` likewise, and the purely decorative status dot is
  `aria-hidden="true"` (its text companion carries the meaning).
- **I9 — Progress bars were invisible to assistive tech.** The three
  `.bar` templates (live send, queued send, incoming) are now
  `role="progressbar"` with min/max/now and a per-file `aria-label`;
  `paintProgress()` (I1) keeps `aria-valuenow` in step at paint cadence,
  and both completion paths set it to 100. No live-region spam: values
  update quietly, the adjacent percent text carries the same numbers.
- **I10 — Repeated row buttons had identical accessible names.** Every
  contact row rendered "Chat / Send file / Rename / Remove", every queue
  row "Send now / Remove", etc. — a screen-reader or voice-control user
  heard the same word repeatedly with no way to tell which device/file it
  acted on. All dynamic buttons now set subject-specific `aria-label`s:
  contact actions (`Chat with <name>`, …), queue Send/Remove (file +
  recipient), history Send/Save again (file), clipboard Copy/Open/Send
  again (text/link/target), folder ZIP (folder name), Accept/Decline
  (file), Cancel download/sending and Pause/Resume (file; Pause's label
  tracks Resume state), and the received-file Save again. Labels via
  `setAttribute`, so sender-controlled names cannot break markup. Pin:
  ≥10 `aria-label` sites plus a behavioural check that rendered Chat
  buttons are named by contact.
- **I11 — The drop zone was mouse-only.** `#dropZone` had a click handler
  and `cursor:pointer` but no tabindex/role/keyboard path. It is now
  `tabindex="0" role="button"` with an `aria-label`, and Enter/Space
  activate it like a click (the Choose files/folder buttons already
  provided an equivalent path; this makes the primary-looking control
  itself reachable).
- **I12 — No authored focus indicator or motion preference.** Only text
  inputs had a `:focus` rule; buttons/select/textarea/drop-zone relied on
  UA defaults. Added `:focus-visible` outlines (transfer + popup) and a
  `prefers-reduced-motion: reduce` rule disabling transitions.
- **I13 — Text colours below WCAG AA contrast.** Measured ratios:
  `#64748b` on `#0f172a` = **3.75** and on `#1e293b` = **3.07** (footer
  12 px, `.empty`, the multisend empty note in HTML *and* the JS template,
  popup `.note` 11 px), and `#94a3b8` on `#334155` = **4.04** (11 px
  offline badge). The `#64748b` sites now use `#94a3b8` (6.96 on
  `#0f172a`, 5.71 on `#1e293b` — the palette's existing hint colour) and
  `.badge.offline` uses `#cbd5e1` (6.97 on `#334155`). No `#64748b`
  remains in app sources (pinned).
- **I14 — Landmark and media naming.** The page wrapper is now
  `<main class="wrap">` (was a plain div; class-based CSS unchanged, so
  no visual change). `#scanVideo` gained an `aria-label`;
  `previewHtml()` takes the file name so preview images announce
  “<name> preview” instead of "preview" (absent name keeps the old alt,
  which the existing pins cover); received-file images now use the file
  name as alt instead of "received image", and received video/audio get
  `aria-label="Received video/audio: <name>"`.
- **I15 — README test count (docs).** 54 → 75 to match the suite below.

### Found, not fixed (mechanism stated)

- **16 KB chunk size retained.** Per-chunk costs that remain are one
  `slice().arrayBuffer()` read and one `send()` per chunk (plus three
  `getConn()` lookups — a regex-normalise + Map get each); the DOM cost,
  the larger term, is gone (I1). Raising CHUNK would cut message/read
  counts 4× at 64 KB and both peers already tolerate any chunk size, but
  it is protocol tuning whose benefit cannot be measured here (no local
  two-browser WebRTC benchmark; passes 1–3 left live flows unverified)
  and interacts with old-peer compatibility — not changed on arithmetic
  alone.
- **Whole-file SHA-256 still buffers the whole file** (`sha256Hex` via
  `blob.arrayBuffer()`, run before the offer in `sendLive()`/`queueOffline()`
  and again on the receiver at `file-end`). This is the pass-2 design
  note standing: `crypto.subtle.digest` is one-shot with no incremental
  API, and the hash must travel in `file-meta` before acceptance, so
  streaming verification means a hand-rolled incremental SHA-256 or a
  protocol change — a redesign, out of scope.
- **Session-retained received files.** `receivedBlobs` object URLs are
  never revoked, `folderGroups` keep blob references for the ZIP button,
  completed `incoming` records keep their chunk arrays, and `sendList`/
  `recvList` items accumulate for the tab's lifetime. That retention is
  what the in-page "Save again" buttons and previews serve; evicting
  entries risks breaking those mid-session, so the lifetime is left as
  designed (a tab reload is the reset). Noted, not changed.
- **Contact-row click is still mouse/touch-only** (`row` click →
  `selectContact`). No action is unreachable by keyboard: each row's
  Chat / Send file buttons perform the same selection and are Tab-reachable
  (now distinctly named, I10). Making rows focusable would add a duplicate
  tab stop per contact whose only effect the buttons already provide.
- **Outbox `idbGetAll()` reads remain in flush/advance paths.**
  `flushOutbox()` and the 3 s `advanceMultiSend()` check still read all
  queue records, but stored values are Blob *handles* — structured-cloning
  them copies no file bytes (unlike the ArrayBuffer chunks in I2), and
  queues are user-scale small. Only the pure-duplicate read (I6) was cut.
- **Native `alert`/`confirm`/`prompt` dialogs retained** (recipient
  errors, Rename, New code, Remove). They are keyboard-operable and
  announced by the browser; replacing them is a UX redesign.
- **Pass 1–3 found-not-fixed items stand unchanged** (chunk framing
  assumes one stream per peer, global `connectionOpenedAt`, primary-only
  Disconnect, demo-relay limits, narrowed `getMyId()` race, double
  right-click pending-send race, store-name trust model). Not redone here.

### Checked, not defects (this pass)

- **Idle cost:** no always-on polling exists. Timers are: scan interval
  (now hidden-tab-skipping, I5), multi-send 3 s advance (only during a
  march), flush retries (5 s, capped ~60 s, only while connecting), and
  `waitForOpen`'s 150 ms poll (only during a connect attempt, ≤20 s).
- **Contrast after fixes:** hint/log greys 5.71–6.96, online badge 5.23,
  queued badge 5.43, offline badge 6.97, log `.err` 6.45 / `.ok` 10.25,
  popup status 8.33 — all ≥4.5 for their small text (ratios measured in
  the audit probe). Touch targets: `.small` buttons ≈32 px tall pass
  WCAG 2.5.8 AA (24 px minimum); enlarging them would change layout.
- **Controls inventory:** every button in both pages is a native
  `<button>` with visible text (no icon-only or div buttons besides the
  drop zone, fixed in I11); `lang="en"`, title, and h1→h2 heading order
  were already correct. Popup ids used in JS (5) all exist in
  `popup.html` (grep this pass; transfer ids are pinned in tests).
- **Referenced files:** the three lazy-loaded libs still exist locally
  and are now fetched from the same relative paths the static tags used;
  `node --check` passes on all of them (below), so a missing-file failure
  would surface as the existing "Could not make the QR/ZIP" alerts, not a
  silent break.

### Tests (exact results)

Extended `tests/run-tests.js`: the rich stub gained child/attribute
tracking, created-element recording, `document.head`/`hidden`, and a
Map-backed fake IndexedDB (compound keys + index, async completion — it
does not model on-disk serialization). 13 new labelled `source pass4:`
pins (labels, live regions, drop-zone keyboard, focus/reduced-motion,
contrast, progressbar+throttle wiring, outbox single-read, lazy libs,
scan downscale, partial format, panel caps, button names, landmark/media)
and 8 new behavioural `pass4 behaviour:` checks (paint-throttle write
counts, receiver onChunk paint count, log cap, chat cap, ensureLib
single-injection/cache, partial append-once + reload round-trip, legacy
v2 partial load, contact-button naming).

- Baseline (pass-3 tree): `node tests/run-tests.js` → **54 passed, 0 failed**.
- After this pass: `node tests/run-tests.js` → **75 passed, 0 failed**
  (exit 0), in the tree and in a fresh copy (`.scratch/fresh`, removed
  after the run).
- `node --check` → OK for `background.js`, `popup.js`, `transfer.js`,
  `tests/run-tests.js`, and all four bundled libs (8 files).
- Headless Chrome 158 `--dump-dom` on `transfer.html` via `file://`
  rendered the edited page (`<main>` landmark, focusable drop zone,
  labelled peer input, 2 live regions present in the DOM dump) and on
  `popup.html` (live region present). `--load-extension` again did not
  produce a runnable extension context on this machine (passes 1–3).

## Unverified (fourth pass, plainly)

- **Real-browser IndexedDB v2→v3 upgrade and `partialChunks` behaviour
  are unverified.** The append-format logic is pinned against the fake
  IDB in tests; a real Chrome upgrade of an existing v2 database
  (preserving `outbox`/`partials` data while adding the compound-key
  store + index), real structured-clone costs, and resume after a genuine
  crash mid-download have not been run. Legacy-record loading is pinned
  only against the fake.
- **Lazy script injection in the MV3 extension page is unverified**
  end-to-end: `ensureLib` is pinned in the stub (one injection, cached
  promise, onload resolution), but loading `lib/jsqr.js` etc. via a
  dynamically inserted `<script>` under the real MV3 CSP, and the
  resulting Scan QR / Show QR / folder-ZIP flows with a camera and a live
  peer, have not been run in Chrome here.
- **No screen reader was run.** Live-region, label, progressbar and
  button-name fixes are pinned structurally (attributes present, names
  computed as intended in stubs); whether announcements arrive at the
  intended moments in a real SR + Chrome pair is untested. Progress-bar
  paint cadence (5/s) and the 640 px scan trade-off likewise have no
  visual/camera verification here.
- **Extension flows in a real browser remain unverified** from passes 1–3
  (two-browser connect/send/resume/multi-send/QR/right-click/TURN), now
  including them under the I1–I5 changes. Pins here are vm-behavioural for
  the pure/throttled/IDB-fake logic and source-level for DOM wiring.
- No build step exists for this repo; nothing was built or faked. No git
  commands were run against remotes; nothing was committed.
