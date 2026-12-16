// LeoShare transfer page v1.6 — PeerJS (WebRTC DataChannel) file transfer.
// Protocol over one DataConnection (per peer; multiple peers at once):
//   {type:'hello', from, displayName}
//   {type:'folder-meta', folder, count, files:[{name,path,size}]}
//   {type:'file-meta', id, name, size, mime, path, folder, sha256, preview}
//   {type:'file-accept', id, resumeFrom} / {type:'file-decline', id}
//   {type:'file-cancel', id}
//   raw ArrayBuffer chunks (16 KB) in order, then {type:'file-end', id}
//   {type:'text', text} / {type:'clipboard', text, from, displayName, at}
//   {type:'missed-notice', from, displayName, items:[{name,size,queuedAt}]}
// Signalling only goes through PeerJS cloud. File bytes travel directly
// browser <-> browser over DTLS-encrypted WebRTC.
//
// v1.2: (1) folder send with paths + ZIP download, (2) pause/resume/
// cancel + SHA-256 verification, (3) multi-send to several contacts in turn, (4) cross-device clipboard, (5) right-click Send
// with LeoShare (via background pending send), (6) transfer history,
// (7) QR show/scan pairing, (8) preview before accepting.

const CHUNK = 16384;
const $ = (id) => document.getElementById(id);
const logEl = $('log'), sendList = $('sendList'), recvList = $('recvList');

let peer = null, conn = null, myId = null, myDisplayName = '';
const conns = new Map();       // code -> DataConnection (multi-peer)
let sendQueue = [];
let sending = false;
let incoming = new Map();      // fileId -> rec
let partials = new Map();      // fileId -> {meta, chunks, received} (resume)
let contacts = [];
let missed = [];
let history = [];
let clipHistory = [];
let lastConnectAttempt = null;
let connectionOpenedAt = 0;
let flushingFor = null;
const connectingPeers = new Set(); // codes with a connect attempt in flight
const lastConnectAttemptAt = {};   // code -> timestamp, connect cooldown
const flushRetryTimers = new Set();
const flushRetryCount = {};        // code -> retries used (cap ~60 s)
const iceStateByPeer = {};         // code -> last ICE connection state
const iceCandidatesByPeer = {};    // code -> {host, srflx, relay}
function isUsable(code) { const c = getConn(code); return !!(c && c.open); }
// Wait for a peer's data channel to actually open (up to ms). Returns true
// if it opened, false on timeout / close. This is the v1.2.1 fix: v1.2
// treated "connect() called" as connected, but PeerJS .open is false
// until the DataChannel opens, so files were queued as "offline" while
// the UI said Connected.
async function waitForOpen(code, ms) {
  code = normaliseCode(code);
  const deadline = Date.now() + (ms || WAIT_OPEN_MS);
  while (Date.now() < deadline) {
    if (isUsable(code)) return true;
    if (!conns.has(code) && !connectingPeers.has(code)) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
  return isUsable(code);
}
let multiSendTargets = [];     // codes, in order, for feature 3
let multiSendTimer = null;
let multiAdvancing = false;    // reentrancy guard for advanceMultiSend()
let pendingClipboard = null;   // {text, target} waiting for a connection
let pendingResendTarget = null;
let folderGroups = new Map();  // folder name -> {count, files:Map path->rec}
let receivedBlobs = new Map(); // fileId -> {url, name, mime}
let scanStream = null, scanTimer = null;

// ---------- Helpers ----------
// v1.4: suppress identical log lines repeated within 10 s — the v1.3
// field log was full of "Already connecting…" / "Waiting for the data
// channel…" repeated every few seconds, which hid the real signal.
const MAX_LOG_LINES = 200;
const lastLogAt = {};
function log(msg, cls) {
  const now = Date.now();
  if (lastLogAt[msg] && now - lastLogAt[msg] < 10000) return;
  lastLogAt[msg] = now;
  // Prune dedup timestamps whose 10 s window has expired so the map
  // cannot grow without bound over a long session.
  if (Object.keys(lastLogAt).length > 1000) {
    for (const k of Object.keys(lastLogAt)) if (now - lastLogAt[k] >= 10000) delete lastLogAt[k];
  }
  const t = new Date().toLocaleTimeString();
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = `[${t}] ${msg}`;
  logEl.appendChild(div);
  // Cap the DOM nodes: this tab is meant to stay open for days, and
  // every distinct line otherwise lives in the page forever (and each
  // append forces a scrollHeight layout via the scroll below).
  while (logEl.children && logEl.children.length > MAX_LOG_LINES) logEl.children[0].remove();
  logEl.scrollTop = logEl.scrollHeight;
}
// How long to wait for a data channel to open before treating the peer
// as offline. v1.3 used 8 s; TURN relay gathering can take longer.
const WAIT_OPEN_MS = 20000;
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}
function fmtSpeed(bps) { return fmtBytes(bps) + '/s'; }
// Progress paints are throttled to 5/s (the final 100% always paints):
// at 16 KB chunks a 100 MB file is 6,400 chunks, and writing the bar
// width + percent text on every chunk forces layout 6,400 times. The
// bar's .2s CSS transition keeps a 200 ms cadence looking smooth.
function paintProgress(rec, received, size, suffix) {
  if (!rec || !size) return;
  const pct = Math.min(100, (received / size) * 100);
  const now = Date.now();
  if (pct < 100 && rec._paintAt && now - rec._paintAt < 200) return;
  rec._paintAt = now;
  if (rec.bar) rec.bar.style.width = pct.toFixed(1) + '%';
  if (rec.barWrap && rec.barWrap.setAttribute) rec.barWrap.setAttribute('aria-valuenow', String(Math.round(pct)));
  if (rec.pctEl) rec.pctEl.textContent = pct.toFixed(0) + '% · ' + fmtBytes(received) + ' / ' + fmtBytes(size) + (suffix || '');
}
function fmtTime(ts) { try { return new Date(ts).toLocaleString(); } catch (e) { return String(ts); } }
function makeId() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  while (s.length < 6) {
    const buf = new Uint8Array(6 - s.length);
    crypto.getRandomValues(buf);
    for (const b of buf) if (s.length < 6 && b < 248) s += chars[b % chars.length];
  }
  return 'leo-' + s;
}
function normaliseCode(raw) {
  let c = (typeof raw === 'string' ? raw : '').trim().toLowerCase();
  if (!c) return '';
  // Accept a pasted QR payload (leoshare://leo-xxxxxx), surrounding
  // text, or a code typed without the hyphen (leoabc123). Prefer a
  // hyphenated match anywhere — a bare match would hit "leoshare"
  // itself in a QR payload.
  const matches = c.match(/leo-?[a-z0-9]+/g) || [];
  const pick = matches.find((x) => x.startsWith('leo-') && x.length > 4)
    || matches.find((x) => x !== 'leoshare' && x.length > 3);
  if (pick) return pick.startsWith('leo-') ? pick : 'leo-' + pick.slice(3);
  c = c.replace(/\s+/g, '');
  if (!c) return '';
  if (!c.startsWith('leo-')) c = 'leo-' + c;
  return c;
}
async function getMyId() {
  const data = await chrome.storage.local.get('leoShareId');
  if (data.leoShareId) return data.leoShareId;
  const id = makeId();
  await chrome.storage.local.set({ leoShareId: id });
  // Re-read: if the popup generated an id at the same moment on first
  // run, the transfer tab converges on the stored value instead of
  // registering with PeerJS under a different code than displayed.
  const again = await chrome.storage.local.get('leoShareId');
  return again.leoShareId || id;
}
function setStatus(text, on) {
  $('statusText').textContent = text;
  $('dot').className = 'status-dot' + (on === true ? ' on' : on === false ? ' off' : '');
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// Sender-controlled file/folder names must never become filesystem paths
// verbatim on this side: strip `..` / absolute / drive segments from ZIP
// entry paths, and reduce download names to a single safe filename.
function safeEntryPath(p) {
  const parts = String(p || '').replace(/\\/g, '/').split('/')
    .filter((s) => s && s !== '.' && s !== '..' && !/^[a-z]:$/i.test(s));
  return parts.join('/') || 'file';
}
function safeDownloadName(name) {
  const base = String(name || '').split(/[\\/]/).filter(Boolean).pop() || 'download';
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  return clean || 'download';
}
function clearEmpty(list) { const e = list.querySelector('.empty'); if (e) e.remove(); }
function notify(title, message) {
  try {
    if (chrome && chrome.notifications && chrome.notifications.create) {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'LeoShare — ' + title,
        message: String(message || '').slice(0, 200),
        priority: 1
      });
      return;
    }
  } catch (e) {}
  log('NOTIFY: ' + title + ' — ' + message);
}
function contactName(code) {
  const c = contacts.find((x) => x.code === code);
  return c ? (c.name || code) : code;
}
function getConn(code) { return conns.get(normaliseCode(code)); }
function sendTo(code, msg) {
  const c = getConn(code);
  if (c && c.open) { c.send(msg); return true; }
  return false;
}
// Pairing trust: a connection the user started from here (they typed or
// selected the code) or an existing contact is established. A brand-new
// inbound peer is not — merely connecting must not silently make them a
// contact (whose files would then auto-accept) or let them overwrite the
// local clipboard. Tapping Accept on their first file establishes them.
function isEstablishedPeer(c) { return !!(c && (c._lsOutbound || getContact(c.peer))); }
async function sha256Hex(blob) {
  try {
    const buf = await blob.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return ''; }
}

// Preview before accepting (feature 8): a small thumbnail / text snippet
// made by the SENDER and sent inside file-meta, so the receiver can see
// what it is before tapping Accept. No file bytes are sent yet.
async function makePreview(file) {
  try {
    if (file.type && file.type.startsWith('image/')) {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 320 / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
      return { kind: 'image', data: canvas.toDataURL('image/jpeg', 0.65) };
    }
    if (file.type && file.type.startsWith('video/')) {
      const url = URL.createObjectURL(file);
      try {
        const thumb = await new Promise((resolve) => {
          const v = document.createElement('video');
          v.muted = true; v.preload = 'metadata'; v.src = url;
          const done = (ok) => { try { URL.revokeObjectURL(url); } catch (e) {} resolve(ok); };
          const to = setTimeout(() => done(null), 3000);
          v.onloadeddata = () => { try { v.currentTime = Math.min(0.5, (v.duration || 1) / 3); } catch (e) { clearTimeout(to); done(null); } };
          v.onseeked = () => {
            clearTimeout(to);
            try {
              const canvas = document.createElement('canvas');
              const scale = Math.min(1, 320 / Math.max(v.videoWidth, 1));
              canvas.width = Math.max(1, Math.round(v.videoWidth * scale));
              canvas.height = Math.max(1, Math.round(v.videoHeight * scale));
              canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
              done({ kind: 'image', data: canvas.toDataURL('image/jpeg', 0.65) });
            } catch (e) { done(null); }
          };
          v.onerror = () => { clearTimeout(to); done(null); };
        });
        return thumb;
      } catch (e) { try { URL.revokeObjectURL(url); } catch (err) {} return null; }
    }
    if (file.type && (file.type.startsWith('text/') || file.type === 'application/json' || file.name.match(/\.(txt|md|csv|json|log)$/i))) {
      const text = await file.slice(0, 1500).text();
      return { kind: 'text', data: text };
    }
  } catch (e) {}
  return null;
}
function previewHtml(preview, name) {
  if (!preview) return '';
  // preview.data comes from the remote peer — only accept the data
  // URLs this app itself generates, and escape the attribute anyway,
  // so a crafted file-meta cannot break out of the src attribute.
  if (preview.kind === 'image' && typeof preview.data === 'string' && /^data:image\/(jpeg|png|gif|webp);base64,[a-z0-9+/=]+$/i.test(preview.data)) return `<div class="preview"><img src="${escapeHtml(preview.data)}" alt="${name ? escapeHtml(name) + ' preview' : 'preview'}"></div>`;
  if (preview.kind === 'text' && preview.data) return `<div class="preview"><pre>${escapeHtml(preview.data)}</pre></div>`;
  return '';
}

// Folder traversal (feature 1): DataTransferItem -> files with relative paths.
async function filesFromDataTransfer(dt) {
  const out = [];
  const items = [...dt.items].filter((i) => i.kind === 'file');
  let usedEntry = false;
  for (const item of items) {
    const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
    if (entry) { usedEntry = true; await walkEntry(entry, '', out); }
  }
  if (!usedEntry) return [...dt.files].map((f) => ({ file: f, path: f.name, folder: '' }));
  return out;
}
async function walkEntry(entry, base, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    const path = (base ? base + '/' : '') + entry.name;
    const folder = base ? base.split('/')[0] : '';
    out.push({ file, path, folder });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    let entries = [];
    let batch;
    do { batch = await new Promise((res, rej) => reader.readEntries(res, rej)); entries = entries.concat(batch); } while (batch.length);
    for (const child of entries) await walkEntry(child, (base ? base + '/' : '') + entry.name, out);
  }
}
async function filesFromFolderInput(input) {
  return [...input.files].map((f) => ({
    file: f, path: f.webkitRelativePath || f.name,
    folder: (f.webkitRelativePath || '').split('/')[0] || ''
  }));
}

// ---------- Contacts ----------
// v1.3: contacts are simple. Add a device once and it IS a contact —
// there is no separate "trusted" step, no Trust/Untrust, and no
// per-contact auto-accept toggle. Files from any contact auto-accept.
let selectedContact = null; // code of the contact you are chatting/sending to
async function loadContacts() {
  const data = await chrome.storage.local.get(['leoShareContacts', 'leoShareDisplayName', 'leoShareAutoAccept']);
  contacts = Array.isArray(data.leoShareContacts) ? data.leoShareContacts : [];
  // Migrate old contacts: drop the trusted flag, they are all trusted now.
  let migrated = false;
  for (const c of contacts) {
    if ('trusted' in c) { delete c.trusted; migrated = true; }
    if (!c.autoAccept) { c.autoAccept = true; migrated = true; }
  }
  myDisplayName = data.leoShareDisplayName || '';
  if (myDisplayName) $('displayName').value = myDisplayName;
  if (data.leoShareAutoAccept) $('autoAccept').checked = true;
  if (migrated) await chrome.storage.local.set({ leoShareContacts: contacts });
  renderContacts();
}
async function saveContacts() {
  await chrome.storage.local.set({ leoShareContacts: contacts });
  renderContacts();
}
function getContact(code) { return contacts.find((x) => x.code === normaliseCode(code)); }
async function upsertContact(code, patch) {
  code = normaliseCode(code);
  if (!code || code === myId) return null;
  let c = contacts.find((x) => x.code === code);
  if (!c) { c = { code, name: code, autoAccept: true, addedAt: Date.now(), lastSeen: 0 }; contacts.push(c); }
  Object.assign(c, patch || {});
  await saveContacts();
  return c;
}
async function removeContact(code) {
  contacts = contacts.filter((x) => x.code !== normaliseCode(code));
  await saveContacts();
  log('Removed contact ' + code);
}
function renderContacts() {
  const list = $('contactList');
  const sel = $('sendToSelect');
  sel.querySelectorAll('option[data-contact]').forEach((o) => o.remove());
  const multi = $('multiSendList');
  // Preserve multi-send ticks across re-renders (a hello/connect
  // upserts a contact and re-renders — ticks must not silently vanish).
  const checkedMulti = new Set([...multi.querySelectorAll('input:checked')].map((i) => i.value));
  multi.innerHTML = '';
  const sorted = [...contacts].sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  if (!sorted.length) {
    list.innerHTML = '<p class="empty">No contacts yet. Connect to a device once, or add one above.</p>';
    multi.innerHTML = '<span style="font-size:12px;color:#94a3b8">No contacts yet.</span>';
    return;
  }
  list.innerHTML = '';
  for (const c of sorted) {
    const opt = document.createElement('option');
    opt.value = c.code; opt.setAttribute('data-contact', '1');
    opt.textContent = (c.name || c.code) + ' (' + c.code + ')';
    sel.appendChild(opt);
    const lab = document.createElement('label');
    lab.innerHTML = `<input type="checkbox" value="${escapeHtml(c.code)}"${checkedMulti.has(c.code) ? ' checked' : ''}> ${escapeHtml(c.name || c.code)}`;
    multi.appendChild(lab);
    const row = document.createElement('div');
    row.className = 'contact-row' + (selectedContact === c.code ? ' selected' : '');
    const online = isUsable(c.code);
    const lastSeen = online ? '● Online now' : (c.lastSeen ? 'Last seen ' + fmtTime(c.lastSeen) : 'Never connected yet');
    row.innerHTML = `<div class="top"><span><span class="name">${escapeHtml(c.name || c.code)}</span><br><span class="code">${escapeHtml(c.code)}</span></span></div>
      <div class="row-meta">${escapeHtml(lastSeen)}</div>
      <div class="row-actions"></div>`;
    // Tap the row itself to select this contact and start chatting/sending.
    row.addEventListener('click', () => selectContact(c.code));
    const actions = row.querySelector('.row-actions');
    const mk = (label, cls, fn, ariaLabel) => {
      const b = document.createElement('button');
      b.className = 'small ' + (cls || 'ghost'); b.textContent = label;
      // Every contact row has identically-worded buttons; without this
      // a screen-reader / voice-control user hears "Chat, Chat, Chat…"
      // with no way to tell which device each one acts on.
      if (ariaLabel) b.setAttribute('aria-label', ariaLabel);
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); }); actions.appendChild(b); return b;
    };
    mk('Chat', '', () => selectContact(c.code, 'chat'), 'Chat with ' + (c.name || c.code));
    mk('Send file', '', () => selectContact(c.code, 'file'), 'Send a file to ' + (c.name || c.code));
    mk('Rename', 'ghost', async () => {
      const name = prompt('Name for ' + c.code + ':', c.name || '');
      if (name && name.trim()) await upsertContact(c.code, { name: name.trim() });
    }, 'Rename contact ' + (c.name || c.code));
    mk('Remove', 'danger', async () => {
      if (confirm('Remove ' + (c.name || c.code) + ' from contacts?')) {
        if (selectedContact === c.code) { selectedContact = null; updateActiveBar(); }
        await removeContact(c.code);
      }
    }, 'Remove contact ' + (c.name || c.code) + ' from contacts');
    list.appendChild(row);
  }
  // Keep the Send-to select on the selected contact after a re-render.
  if (selectedContact) sel.value = selectedContact;
  updateActiveBar();
}

// Select a contact: they become the recipient for files, clipboard and
// chat, and LeoShare connects to them (once — v1.2.1's connect guard).
function selectContact(code, action) {
  code = normaliseCode(code);
  if (!code) return;
  selectedContact = code;
  $('sendToSelect').value = code;
  $('peerInput').value = code;
  renderContacts();
  if (!isUsable(code)) connectTo(code);
  else log('Selected ' + contactName(code) + ' — ready to chat and send.');
  if (action === 'chat') {
    $('msgInput').focus();
    $('msgInput').scrollIntoView({ block: 'center' });
  } else if (action === 'file') {
    $('fileInput').click();
  } else if (action === 'clip') {
    $('clipText').focus();
    $('clipText').scrollIntoView({ block: 'center' });
  }
}
function updateActiveBar() {
  const bar = $('activeBar');
  const hint = $('activeHint');
  const chatHint = $('chatHint');
  if (!selectedContact) {
    if (bar) bar.style.display = 'none';
    if (hint) hint.textContent = 'No contact selected yet — tap a contact above.';
    if (chatHint) chatHint.textContent = 'Pick a contact above first, then type here.';
    return;
  }
  const name = contactName(selectedContact);
  if (bar) {
    bar.style.display = 'flex';
    const t = $('activeBarText');
    // Show the ICE state here instead of repeating "connecting…" —
    // that is new information, not a repeat of the status line.
    if (t) t.innerHTML = 'Chatting with <b>' + escapeHtml(name) + '</b>' + (isUsable(selectedContact) ? ' ● connected' : ' — ICE: ' + (iceStateByPeer[selectedContact] || 'checking…'));
  }
  if (hint) hint.textContent = 'Sending to ' + name + '.';
  if (chatHint) chatHint.textContent = 'Messages go to ' + name + '.';
}

// ---------- Missed list ----------
async function loadMissed() {
  const data = await chrome.storage.local.get('leoShareMissed');
  missed = Array.isArray(data.leoShareMissed) ? data.leoShareMissed : [];
  renderMissed();
}
async function saveMissed() {
  await chrome.storage.local.set({ leoShareMissed: missed.slice(0, 50) });
  renderMissed();
}
function renderMissed() {
  const list = $('missedList');
  if (!missed.length) { list.innerHTML = '<p class="empty">No missed transfers.</p>'; return; }
  list.innerHTML = '';
  for (const m of [...missed].reverse()) {
    const row = document.createElement('div');
    row.className = 'missed-row';
    row.innerHTML = `<div class="top"><span><b>${escapeHtml(m.name)}</b> · ${fmtBytes(m.size)}</span><span class="badge queued">Missed</span></div>
      <div class="row-meta">From ${escapeHtml(m.fromName || m.from)} · tried ${fmtTime(m.at)} while this browser was offline / closed. The file itself is still on their device — it will arrive when you connect to them.</div>`;
    list.appendChild(row);
  }
}

// ---------- Transfer history (feature 6) ----------
async function loadHistory() {
  const data = await chrome.storage.local.get(['leoShareHistory', 'leoShareClipboard']);
  history = Array.isArray(data.leoShareHistory) ? data.leoShareHistory : [];
  clipHistory = Array.isArray(data.leoShareClipboard) ? data.leoShareClipboard : [];
  renderHistory();
  renderClipboard();
}
async function addHistory(entry) {
  history.unshift({ id: 'h-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), at: Date.now(), ...entry });
  history = history.slice(0, 200);
  try { await chrome.storage.local.set({ leoShareHistory: history }); } catch (e) {}
  renderHistory();
}
function renderHistory() {
  const list = $('historyList');
  const q = ($('historySearch').value || '').toLowerCase();
  const f = $('historyFilter').value || 'all';
  const rows = history.filter((h) => (f === 'all' || h.direction === f) && (!q || (h.name + ' ' + (h.peerName || h.peer || '')).toLowerCase().includes(q)));
  if (!rows.length) { list.innerHTML = '<p class="empty">No transfers yet.</p>'; return; }
  list.innerHTML = '';
  for (const h of rows.slice(0, 60)) {
    const row = document.createElement('div');
    row.className = 'hist-row';
    const dir = h.direction === 'sent' ? '📤 Sent' : '📥 Received';
    const who = h.direction === 'sent' ? 'to ' + (h.peerName || h.peer) : 'from ' + (h.peerName || h.peer);
    const ver = h.shaVerified === true ? ' · ✓ verified' : h.shaVerified === false ? ' · ⚠ checksum mismatch' : '';
    row.innerHTML = `<div class="top"><span><b>${escapeHtml(h.name)}</b> · ${fmtBytes(h.size || 0)}</span><span class="badge ${h.status === 'complete' ? '' : 'offline'}">${escapeHtml(h.status || '')}</span></div>
      <div class="row-meta">${dir} ${escapeHtml(who)} · ${fmtTime(h.at)}${h.path && h.path !== h.name ? ' · ' + escapeHtml(h.path) : ''}${ver}</div>
      <div class="row-actions"></div>`;
    const actions = row.querySelector('.row-actions');
    if (h.direction === 'sent') {
      const b = document.createElement('button');
      b.className = 'small ghost'; b.textContent = 'Send again…';
      b.setAttribute('aria-label', 'Send ' + h.name + ' again to ' + (h.peerName || h.peer));
      b.addEventListener('click', () => {
        pendingResendTarget = h.peer;
        $('fileInput').click();
        log('Choose the file to send again to ' + (h.peerName || h.peer));
      });
      actions.appendChild(b);
    }
    if (h.direction === 'received' && receivedBlobs.has(h.fileId)) {
      const b = document.createElement('button');
      b.className = 'small ghost'; b.textContent = 'Save again';
      b.setAttribute('aria-label', 'Save ' + h.name + ' again');
      b.addEventListener('click', () => {
        const r = receivedBlobs.get(h.fileId);
        const a = document.createElement('a'); a.href = r.url; a.download = safeDownloadName(r.name); a.click();
      });
      actions.appendChild(b);
    }
    list.appendChild(row);
  }
}

// ---------- Clipboard history (feature 4) ----------
async function addClipHistory(item) {
  clipHistory.unshift({ at: Date.now(), ...item });
  clipHistory = clipHistory.slice(0, 20);
  // A failed save (quota) must not abort the receive path — the text
  // still reaches the Clipboard box below.
  try { await chrome.storage.local.set({ leoShareClipboard: clipHistory }); } catch (e) {}
  renderClipboard();
}
function renderClipboard() {
  const list = $('clipboardList');
  if (!clipHistory.length) { list.innerHTML = '<p class="empty">Nothing shared yet.</p>'; return; }
  list.innerHTML = '';
  for (const item of clipHistory) {
    const row = document.createElement('div');
    row.className = 'clip-row';
    const isUrl = /^https?:\/\//i.test(item.text || '');
    row.innerHTML = `<div style="font-size:14px;word-break:break-word">${escapeHtml((item.text || '').slice(0, 300))}</div>
      <div class="row-meta">${item.direction === 'sent' ? 'Sent to ' : 'From '}${escapeHtml(item.peerName || item.peer || '')} · ${fmtTime(item.at)}</div>
      <div class="row-actions"></div>`;
    const actions = row.querySelector('.row-actions');
    const copyBtn = document.createElement('button');
    copyBtn.className = 'small ghost'; copyBtn.textContent = 'Copy';
    copyBtn.setAttribute('aria-label', 'Copy clipboard text: ' + (item.text || '').slice(0, 80));
    copyBtn.addEventListener('click', async () => { await navigator.clipboard.writeText(item.text); copyBtn.textContent = 'Copied ✓'; setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500); });
    actions.appendChild(copyBtn);
    if (isUrl) {
      const openBtn = document.createElement('button');
      openBtn.className = 'small'; openBtn.textContent = 'Open link';
      openBtn.setAttribute('aria-label', 'Open link: ' + item.text);
      openBtn.addEventListener('click', () => window.open(item.text, '_blank'));
      actions.appendChild(openBtn);
    }
    const sendBtn = document.createElement('button');
    sendBtn.className = 'small ghost'; sendBtn.textContent = 'Send again';
    sendBtn.setAttribute('aria-label', 'Send this clipboard text to ' + (item.peerName || item.peer || 'the other device') + ' again');
    sendBtn.addEventListener('click', () => { $('clipText').value = item.text; sendClipboardText(item.text, item.peer); });
    actions.appendChild(sendBtn);
    list.appendChild(row);
  }
}

// ---------- Offline queue — IndexedDB ----------
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('leoshare-db', 3);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('outbox')) req.result.createObjectStore('outbox', { keyPath: 'id' });
      if (!req.result.objectStoreNames.contains('partials')) req.result.createObjectStore('partials', { keyPath: 'id' });
      if (!req.result.objectStoreNames.contains('partialChunks')) {
        const s = req.result.createObjectStore('partialChunks', { keyPath: ['id', 'seq'] });
        s.createIndex('byId', 'id');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function idbTx(store, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const idbAdd = (rec) => idbTx('outbox', 'readwrite', (s) => s.add(rec));
const idbPut = (rec) => idbTx('outbox', 'readwrite', (s) => s.put(rec));
const idbDelete = (id) => idbTx('outbox', 'readwrite', (s) => s.delete(id));
const idbGetAll = () => idbTx('outbox', 'readonly', (s) => s.getAll());
const idbGet = (id) => idbTx('outbox', 'readonly', (s) => s.get(id));
const partialPut = (rec) => idbTx('partials', 'readwrite', (s) => s.put(rec));
const partialGetAll = () => idbTx('partials', 'readonly', (s) => s.getAll());
// Partial bytes live in append-only batch records (`partialChunks`,
// one batch per ~1 MB saved) instead of one growing record rewritten
// on every save: rewriting the whole record each MB writes
// size^2/(2 MB) bytes in total (5,050 MB for a 100 MB file, with a
// full structured clone on the main thread at every step), while
// appends persist each byte once. Legacy v2 `partials` records that
// carry an inline `chunks` array still load (see loadPartials).
const partialChunkPut = (rec) => idbTx('partialChunks', 'readwrite', (s) => s.put(rec));
async function partialChunksFor(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction('partialChunks').objectStore('partialChunks').index('byId').getAll(id);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}
async function partialChunksDelete(id) {
  const db = await openDB();
  const keys = await new Promise((resolve, reject) => {
    const req = db.transaction('partialChunks').objectStore('partialChunks').index('byId').getAllKeys(id);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  for (const k of keys) {
    await new Promise((resolve, reject) => {
      const req = db.transaction('partialChunks', 'readwrite').objectStore('partialChunks').delete(k);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }
}
// Deletes the meta record and every appended batch for a partial.
// (Callers treat this best-effort, as before: a failure is caught by
// them and at worst leaves an orphan record cleaned up at load.)
const partialDelete = async (id) => {
  await idbTx('partials', 'readwrite', (s) => s.delete(id));
  try { await partialChunksDelete(id); } catch (e) {}
};

async function syncOutboxCount(preloaded) {
  try {
    // renderOutbox already fetched every record once; re-reading the
    // whole outbox just to count queued rows doubled that work.
    const all = preloaded || await idbGetAll();
    const queued = all.filter((r) => r.status === 'queued' || r.status === 'sending').length;
    await chrome.storage.local.set({ leoShareOutboxCount: queued });
    $('queueCount').textContent = queued ? `(${queued} waiting)` : '';
  } catch (e) {}
}
async function loadPartials() {
  try {
    const all = await partialGetAll();
    for (const p of all) {
      // Legacy (v2) records carry bytes inline in `chunks`; current
      // records carry only meta + counts and the bytes are the
      // appended `partialChunks` batches written so far. The kept
      // count is recomputed from the batches actually present, so a
      // crash between a batch put and its meta put resumes from the
      // bytes on disk, never from a count that overstates them.
      const legacy = Array.isArray(p.chunks);
      let chunks = legacy ? p.chunks : null;
      let batchesSaved = p.batchesSaved || 0;
      if (!chunks) {
        try {
          const recs = (await partialChunksFor(p.id)).filter((r) => r.seq < batchesSaved).sort((a, b) => a.seq - b.seq);
          chunks = [];
          for (const r of recs) for (const b of r.bufs || []) chunks.push(b);
          batchesSaved = recs.length;
        } catch (e) { chunks = null; }
      }
      const actual = chunks ? chunks.reduce((n, b) => n + (b.byteLength || 0), 0) : 0;
      if (p.meta && actual > 0 && actual < p.meta.size) {
        // persistedChunks is 0 for legacy records: their first new
        // save re-persists every chunk as batch 0 (see savePartial),
        // so nothing is lost in the format switch.
        partials.set(p.id, { meta: p.meta, chunks, received: actual, batchesSaved: legacy ? 0 : batchesSaved, persistedChunks: legacy ? 0 : chunks.length });
        log(`Resumable partial kept: ${p.meta.name} (${fmtBytes(actual)} / ${fmtBytes(p.meta.size)})`);
      } else {
        // Complete (file-end lost), empty, or corrupt records are not
        // resumable — delete them instead of leaving a full copy of
        // the file sitting in IndexedDB forever. A re-offer of that
        // file simply starts from 0.
        await partialDelete(p.id).catch(() => {});
      }
    }
  } catch (e) {}
}
async function savePartial(id) {
  const rec = incoming.get(id);
  if (!rec || rec.done) return;
  try {
    // Append only the chunks not yet persisted, as one new batch
    // record; the meta record stays tiny (no bytes). `end` is captured
    // before the await: chunks arriving during it are persisted by a
    // later save, and claiming them saved here would leave a hole in
    // the resumed file. Concurrent saves reuse the same seq with a
    // superset slice, which overwrites harmlessly in IDB order.
    const from = rec._savedChunks || 0;
    const end = rec.chunks.length;
    if (end > from) {
      const seq = rec._savedBatches || 0;
      await partialChunkPut({ id, seq, bufs: rec.chunks.slice(from, end) });
      rec._savedChunks = Math.max(rec._savedChunks || 0, end);
      rec._savedBatches = Math.max(rec._savedBatches || 0, seq + 1);
    }
    await partialPut({ id, meta: rec.meta, received: rec.received, chunksSaved: rec._savedChunks || from, batchesSaved: rec._savedBatches || 0 });
  } catch (e) {}
}

// ---------- Outbox rendering / queueing ----------
async function renderOutbox() {
  const list = $('outboxList');
  let all = [];
  try { all = await idbGetAll(); } catch (e) { all = []; }
  all.sort((a, b) => a.queuedAt - b.queuedAt);
  await syncOutboxCount(all);
  if (!all.length) { list.innerHTML = '<p class="empty">Queue is empty.</p>'; return; }
  list.innerHTML = '';
  for (const r of all) {
    const row = document.createElement('div');
    row.className = 'queue-row';
    const badge = r.status === 'delivered' ? '<span class="badge">Delivered ✓</span>'
      : r.status === 'declined' ? '<span class="badge offline">Declined</span>'
      : r.status === 'sending' ? '<span class="badge queued">Sending…</span>'
      : '<span class="badge queued">Queued</span>';
    row.innerHTML = `<div class="top"><span><b>${escapeHtml(r.name)}</b> · ${fmtBytes(r.size)}</span>${badge}</div>
      <div class="row-meta">To ${escapeHtml(r.toName || r.to)} · queued ${fmtTime(r.queuedAt)}${r.path && r.path !== r.name ? ' · ' + escapeHtml(r.path) : ''}${r.status === 'queued' ? ' · will send automatically when they come online' : ''}</div>
      <div class="row-actions"></div>`;
    const actions = row.querySelector('.row-actions');
    const mk = (label, cls, fn, disabled, ariaLabel) => {
      const b = document.createElement('button');
      b.className = 'small ' + (cls || 'ghost'); b.textContent = label; b.disabled = !!disabled;
      if (ariaLabel) b.setAttribute('aria-label', ariaLabel);
      b.addEventListener('click', fn); actions.appendChild(b);
    };
    mk('Send now', '', async () => {
      if (!getConn(r.to)) { log('Send now: connecting to ' + (r.toName || r.to) + '…'); connectTo(r.to); if (await waitForOpen(r.to, WAIT_OPEN_MS)) await flushOutbox(r.to); else await renderOutbox(); return; }
      if (!getConn(r.to).open) { alert('Still connecting to ' + (r.toName || r.to) + ' — the data channel isn’t open yet. Wait a few seconds; queued files send automatically when it opens.'); return; }
      await flushOutbox(r.to);
    }, r.status === 'delivered', 'Send ' + r.name + ' to ' + (r.toName || r.to) + ' now');
    mk('Remove', 'danger', async () => { await idbDelete(r.id); renderOutbox(); }, false, 'Remove ' + r.name + ' from the queue');
    list.appendChild(row);
  }
}

async function queueOffline(entries, targetCode) {
  const target = normaliseCode(targetCode);
  const toName = contactName(target);
  let queued = 0;
  // Dedupe: the same file (name + size) for the same peer, already
  // queued, is not queued a second time — v1.2 queued the same PDF twice.
  let existing = [];
  try { existing = await idbGetAll(); } catch (e) {}
  for (const e of entries) {
    const f = e.file;
    if (existing.some((r) => r.to === target && r.name === f.name && r.size === f.size && (r.status === 'queued' || r.status === 'sending'))) {
      log('Already queued: ' + f.name + ' for ' + toName + ' — not queueing it again.');
      continue;
    }
    const preview = await makePreview(f);
    const sha256 = await sha256Hex(f);
    const rec = {
      id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      to: target, toName, name: f.name, size: f.size, mime: f.type || 'application/octet-stream',
      path: e.path || f.name, folder: e.folder || '', preview: preview || null, sha256: sha256 || '',
      blob: f, queuedAt: Date.now(), status: 'queued', wasOffline: true
    };
    try { await idbAdd(rec); } catch (err) { log('Could not save ' + f.name + ' to queue: ' + err, 'err'); continue; }
    queued++;
    log(`Queued ${f.name} (${fmtBytes(f.size)}) for ${toName} — they are offline.`, 'err');
  }
  await renderOutbox();
  if (queued) {
    notify(toName + ' is offline', queued === 1
      ? `1 file queued for ${toName}. It will send automatically when they come online.`
      : `${queued} files queued for ${toName}. They will send automatically when they come online.`);
  }
  return queued;
}

async function flushOutbox(peerCode) {
  peerCode = normaliseCode(peerCode);
  if (!peerCode) return;
  if (flushingFor === peerCode) return;
  const c = getConn(peerCode);
  if (!c) return;
  if (!c.open) {
    // Data channel still opening — the open handler flushes when it
    // opens. Keep retrying every 5 s while it is still connecting
    // (up to ~60 s) in case that handler already ran.
    log('Waiting for the data channel to ' + contactName(peerCode) + ' to open before sending queued files…');
    if (!flushRetryTimers.has(peerCode)) {
      flushRetryTimers.add(peerCode);
      flushRetryCount[peerCode] = (flushRetryCount[peerCode] || 0) + 1;
      setTimeout(() => {
        flushRetryTimers.delete(peerCode);
        if (connectingPeers.has(peerCode) && flushRetryCount[peerCode] < 12) flushOutbox(peerCode);
        else flushRetryCount[peerCode] = 0;
      }, 5000);
    }
    return;
  }
  let all = [];
  try { all = await idbGetAll(); } catch (e) { return; }
  const mine = all.filter((r) => r.to === peerCode && r.status === 'queued').sort((a, b) => a.queuedAt - b.queuedAt);
  if (!mine.length) return;
  flushingFor = peerCode;
  try {
    const missedItems = mine.filter((r) => r.wasOffline || r.queuedAt < connectionOpenedAt)
      .map((r) => ({ name: r.name, size: r.size, queuedAt: r.queuedAt }));
    if (missedItems.length) {
      try { c.send({ type: 'missed-notice', from: myId, displayName: myDisplayName, items: missedItems }); } catch (e) {}
    }
    const folders = [...new Set(mine.map((r) => r.folder).filter(Boolean))];
    for (const folder of folders) {
      const files = mine.filter((r) => r.folder === folder);
      try { c.send({ type: 'folder-meta', folder, count: files.length, files: files.map((r) => ({ name: r.name, path: r.path, size: r.size })) }); } catch (e) {}
    }
    for (const rec of mine) {
      const blob = rec.blob;
      if (!blob) continue;
      await idbPut({ ...rec, status: 'sending' });
      await renderOutbox();
      clearEmpty(sendList);
      const el = document.createElement('div');
      el.className = 'file-item';
      el.innerHTML = `<div class="file-head"><span class="name">📤 ${escapeHtml(rec.path || rec.name)}</span><span class="meta">${fmtBytes(rec.size)} · queued ${fmtTime(rec.queuedAt)}</span></div>
        <div class="file-foot"><span class="st">Sending queued file… waiting for accept</span><span class="pct"></span></div>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Sending queued ${escapeHtml(rec.name)}"><div></div></div>
        <div class="row-actions"></div>`;
      sendList.prepend(el);
      addSendControls(el, rec.id, rec.name);
      const item = {
        id: rec.id, outboxId: rec.id, target: peerCode, file: blob, fileName: rec.name, path: rec.path, folder: rec.folder,
        preview: rec.preview, sha256: rec.sha256,
        el, bar: el.querySelector('.bar > div'), barWrap: el.querySelector('.bar'),
        statusEl: el.querySelector('.st'), pctEl: el.querySelector('.pct'),
        accepted: false, sent: 0, paused: false
      };
      sendQueue.push(item);
      c.send({ type: 'file-meta', id: rec.id, name: rec.name, size: rec.size, mime: rec.mime, path: rec.path, folder: rec.folder, sha256: rec.sha256, preview: rec.preview });
      log(`Sending queued file ${rec.name} to ${contactName(peerCode)}…`);
    }
    pumpSendQueue();
  } finally {
    flushingFor = null;
  }
}

// ---------- TURN relay (v1.5 + v1.6) ----------
// v1.4's TURN was dead: it used the static pair
// username openrelayproject / credential openrelayproject against
// openrelay.metered.ca. That pair is stale — Metered no longer accepts
// it — so every allocate failed with ICE error 701 and relay 0 in the
// field log. The no-signup mechanism Metered still documents is
// STATIC AUTH on staticauth.openrelay.metered.ca: the client computes
// a time-limited credential itself,
//   username = "<unix expiry>:leoshare"
//   credential = base64(HMAC-SHA1("openrelayprojectsecret", username))
// (the standard coturn TURN REST API scheme, same as Nextcloud Talk
// uses; the secret is Metered's own published shared value, not a
// private password). Credentials expire after 24 h, so they are
// computed fresh every time a Peer is created — never stored.
// v1.6: the staticauth relay ALSO failed in the field test
// (2026-11-10 17:45, leo-tshxwm: 701, relay 0, ICE never left
// gathering — and the host is TCP-reachable, so this is the relay
// refusing the allocate, not the network blocking it). So v1.6 adds
// a second no-signup demo relay as fallback: freeturn.net
// (turn:freeturn.net:3478 + turns:freeturn.net:5349, username/password
// free/free, no account). If both demo relays refuse, the durable fix
// is your own TURN — see TURN_SETUP.md (free Metered account, or
// self-hosted coturn on the Oracle Always Free VM).
let turnMode = 'shared demo relays (staticauth + freeturn)';
async function computeStaticAuthTurn() {
  const expiry = Math.floor(Date.now() / 1000) + 86400;
  const username = expiry + ':leoshare';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('openrelayprojectsecret'), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(username));
  const credential = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return { username, credential };
}
async function buildIceServers() {
  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:openrelay.metered.ca:80' }
  ];
  // A custom TURN (your own Metered account, or coturn on the
  // OptiPlex) wins if one is saved in Settings — see the Relay card.
  let custom = null;
  try {
    const data = await chrome.storage.local.get('leoShareTurn');
    custom = data.leoShareTurn || null;
  } catch (e) {}
  if (custom && custom.url && custom.username && /^(turn|turns|stun):/i.test(custom.url)) {
    turnMode = 'custom TURN (' + custom.url + ')';
    servers.push({ urls: custom.url, username: custom.username, credential: custom.password || '' });
  } else if (custom && custom.url && !/^(turn|turns|stun):/i.test(custom.url)) {
    log('Saved TURN server "' + custom.url + '" has no turn:/turns:/stun: scheme — ignoring it (edit it in the Relay card).', 'err');
  }
  try {
    const sa = await computeStaticAuthTurn();
    for (const urls of [
      'turn:staticauth.openrelay.metered.ca:80',
      'turn:staticauth.openrelay.metered.ca:443',
      'turn:staticauth.openrelay.metered.ca:443?transport=tcp',
      'turns:staticauth.openrelay.metered.ca:443'
    ]) servers.push({ urls, username: sa.username, credential: sa.credential });
    if (!custom) log('Relay: using the shared demo TURNs — staticauth (fresh credentials, valid 24 h) + freeturn (free/free) as fallback.');
    else log('Relay: custom TURN set, shared demo TURNs kept as fallback.');
  } catch (e) {
    log('Could not compute TURN credentials — direct connection only. (' + (e.message || e) + ')', 'err');
  }
  // v1.6 second demo relay: freeturn.net, no account, username/password
  // free/free. ICE tries every server in the list, so a working relay
  // here is enough even when staticauth refuses.
  for (const urls of [
    'turn:freeturn.net:3478',
    'turn:freeturn.net:3478?transport=tcp',
    'turns:freeturn.net:5349'
  ]) servers.push({ urls, username: 'free', credential: 'free' });
  return servers;
}

// ---------- Peer setup (multi-connection) ----------
async function initPeer() {
  myId = await getMyId();
  $('myCode').textContent = myId;
  setStatus('Connecting to signalling server…');
  log('Your code is ' + myId + ' — share it with the other device.');
  await loadContacts();
  await loadMissed();
  await loadHistory();
  await loadPartials();
  await renderOutbox();
  const iceServers = await buildIceServers();
  log('Relay in use: ' + turnMode);
  peer = new Peer(myId, { debug: 0, config: { iceServers } });
  peer.on('open', (id) => {
    setStatus('Online — ready. Paste the other device’s code to connect, or tap a contact.', true);
    log('Online as ' + id, 'ok');
  });
  peer.on('connection', (c) => {
    log('Incoming connection from ' + c.peer);
    attachConn(c);
  });
  peer.on('error', (err) => {
    console.error(err);
    if (err.type === 'unavailable-id') {
      log('Code already in use — generating a fresh one…', 'err');
      try { peer.destroy(); } catch (e) {}
      chrome.storage.local.remove('leoShareId').then(() => initPeer());
    } else if (err.type === 'peer-unavailable') {
      // Bundled PeerJS 1.5.4 reports "Could not connect to peer leo-…"
      // — parse the code from the message so concurrent connects are
      // not misattributed to the most recent attempt. Fall back to
      // lastConnectAttempt if the format ever changes.
      const m = String(err.message || '').match(/leo-[a-z0-9]+/i);
      const target = m ? m[0].toLowerCase() : lastConnectAttempt;
      if (target) {
        connectingPeers.delete(target);
        // Remove the stuck half-open connection, or every later
        // connectTo() to this peer is blocked by "already connecting".
        const stale = conns.get(target);
        if (stale) {
          conns.delete(target);
          if (conn === stale) conn = [...conns.values()].pop() || null;
          try { stale.close(); } catch (e) {}
        }
        if (!conns.size) {
          $('connectBtn').disabled = false;
          $('disconnectBtn').disabled = true;
        }
        updateActiveBar();
      }
      setStatus('That device is not online. Files for them stay queued — they will send when they come online.', false);
      log('Peer unavailable: ' + (err.message || target), 'err');
      if (target) notify(contactName(target) + ' is offline', 'That device is not online right now. Anything you send them will be queued and delivered when they come online.');
      advanceMultiSend();
    } else {
      setStatus('Error: ' + err.type + ' — reload this tab to retry.', false);
      log('Peer error (' + err.type + '): ' + (err.message || ''), 'err');
    }
  });
  peer.on('disconnected', () => {
    setStatus('Disconnected from signalling — reconnecting…', false);
    log('Lost signalling connection, reconnecting…', 'err');
    peer.reconnect();
  });
  // Pick up a right-click "Send with LeoShare" only now that the Peer
  // exists — connectTo() needs it. (It previously ran before Peer
  // creation, so a specific-device send on a fresh tab just alerted.)
  await consumePendingSend();
}

function attachConn(c, outbound) {
  // v1.2.1: ONE connection per peer, kept from the first attempt — even
  // while it is still connecting. v1.2 only rejected a duplicate when the
  // existing conn was already .open, so a second connect (or an incoming
  // conn while our outgoing one was still opening) overwrote the map and
  // orphaned the first conn. Its close handler then deleted the live one.
  if (conns.has(c.peer)) {
    // A user-initiated attempt upgrades an inbound-kept connection to
    // established (the user just named this code themselves).
    if (outbound && !conns.get(c.peer)._lsOutbound) conns.get(c.peer)._lsOutbound = true;
    log('Already have a connection to ' + c.peer + ' — ignoring this duplicate.');
    try { c.close(); } catch (e) {}
    return;
  }
  c._lsOutbound = !!outbound;
  conns.set(c.peer, c);
  connectingPeers.add(c.peer);
  conn = c; // primary = most recent, for the Disconnect button / messages
  $('connectBtn').disabled = true;
  $('disconnectBtn').disabled = false;
  $('peerInput').value = c.peer;
  // Do NOT say "Connected" here — the data channel is not open yet.
  setStatus('Connecting to ' + contactName(c.peer) + '… (opening data channel)', false);
  log('Connecting to ' + c.peer + '… (waiting for data channel to open)');
  // v1.4 ICE diagnostics: watch the real connection underneath, so the
  // log says WHERE it stops — checking, failed, disconnected, or no
  // relay candidate at all — instead of just "waiting…".
  try {
    const pc = c.peerConnection;
    if (pc) {
      iceCandidatesByPeer[c.peer] = { host: 0, srflx: 0, relay: 0 };
      pc.onicecandidate = (e) => {
        if (!e || !e.candidate) return;
        const cand = String(e.candidate.candidate || '');
        const m = cand.match(/ typ (\w+)/);
        const type = m ? m[1] : 'unknown';
        const counts = iceCandidatesByPeer[c.peer] || (iceCandidatesByPeer[c.peer] = { host: 0, srflx: 0, relay: 0 });
        if (counts[type] !== undefined) counts[type]++;
      };
      pc.onicecandidateerror = (e) => {
        // Chrome's 701 = TURN allocation failed: the relay refused the
        // credentials, or is unreachable. 401/403 are the same story.
        const code = e.errorCode || e.errorText || 'unknown';
        const meaning = code === 701 ? 'TURN allocation failed (relay refused / unreachable)'
          : code === 401 || code === 403 ? 'TURN credentials rejected'
          : 'TURN/STUN error';
        log('ICE candidate error for ' + contactName(c.peer) + ': ' + code + ' — ' + meaning + '. Relay in use: ' + turnMode + '.', 'err');
      };
      pc.oniceconnectionstatechange = () => {
        const s = pc.iceConnectionState;
        iceStateByPeer[c.peer] = s;
        log('ICE to ' + contactName(c.peer) + ': ' + s);
        if (s === 'failed' || s === 'disconnected') {
          setStatus('Connection to ' + contactName(c.peer) + ' failed at the network step (ICE ' + s + '). Try again, or check whether the network blocks WebRTC.', false);
        }
        updateActiveBar();
      };
      pc.onconnectionstatechange = () => log('Connection state to ' + contactName(c.peer) + ': ' + pc.connectionState);
    }
  } catch (e) {}
  // 30 s watchdog: if the channel still isn't open, say so once, with
  // the ICE state and candidate census — that is the diagnosis.
  setTimeout(() => {
    if (getConn(c.peer) === c && !c.open) {
      const counts = iceCandidatesByPeer[c.peer] || { host: 0, srflx: 0, relay: 0 };
      let gathering = '';
      try { gathering = c.peerConnection ? ', gathering: ' + c.peerConnection.iceGatheringState : ''; } catch (e) {}
      log('Still no data channel to ' + contactName(c.peer) + ' after 30 s — ICE: ' + (iceStateByPeer[c.peer] || 'no state change yet') + gathering + ', candidates: host ' + counts.host + ' / server-reflexive ' + counts.srflx + ' / relay ' + counts.relay + '. Relay 0 means the TURN relay did not answer either. Relay in use: ' + turnMode + '.', 'err');
      setStatus('Still connecting to ' + contactName(c.peer) + '… ICE: ' + (iceStateByPeer[c.peer] || 'no state change yet') + ' — see the Activity log.', false);
    }
  }, 30000);
  c.on('data', (data) => onData(data, c));
  c.on('close', async () => {
    log('Connection to ' + c.peer + ' closed. Queued files stay queued.');
    connectingPeers.delete(c.peer);
    // Persist any partial downloads from this peer for resume.
    for (const rec of incoming.values()) {
      if (rec.fromPeer === c.peer && rec.accepted && !rec.done && rec.received > 0) await savePartial(rec.meta.id);
    }
    // Only delete the map entry if it is still THIS conn — a stale close
    // must never delete a newer live connection (v1.2 bug).
    if (conns.get(c.peer) === c) conns.delete(c.peer);
    if (conn === c) conn = [...conns.values()].pop() || null;
    if (!conns.size) {
      $('connectBtn').disabled = false;
      $('disconnectBtn').disabled = true;
      setStatus('Online — ready. Paste the other device’s code to connect, or tap a contact.', true);
    }
    renderOutbox();
    updateActiveBar();
    advanceMultiSend();
  });
  c.on('error', (e) => {
    connectingPeers.delete(c.peer);
    log('Connection error: ' + (e.message || e), 'err');
  });
  c.on('open', async () => {
    connectingPeers.delete(c.peer);
    connectionOpenedAt = Date.now();
    const counts = iceCandidatesByPeer[c.peer] || { host: 0, srflx: 0, relay: 0 };
    setStatus('Connected to ' + contactName(c.peer) + ' ✓ — data channel open, you can send files now.', true);
    log('Data channel open to ' + c.peer + ' — ready to send. ICE: ' + (iceStateByPeer[c.peer] || 'connected') + ', relay candidates: ' + counts.relay + (counts.relay ? ' (via TURN relay)' : ' (direct)'), 'ok');
    if (isEstablishedPeer(c)) await upsertContact(c.peer, { lastSeen: Date.now() });
    else log('New device connected: ' + c.peer + ' — not added as a contact yet. Tap Accept on a file from them, or Add contact, to trust them.');
    try { c.send({ type: 'hello', from: myId, displayName: myDisplayName }); } catch (e) {}
    if (pendingClipboard && (pendingClipboard.target === 'connected' || pendingClipboard.target === c.peer)) {
      const text = pendingClipboard.text;
      pendingClipboard = null;
      sendClipboardText(text, c.peer);
    }
    flushOutbox(c.peer);
    pumpSendQueue(); // resume a live item unpaused while offline
    updateActiveBar();
  });
}

function connectTo(code) {
  code = normaliseCode(code);
  if (!code) { alert('Paste the other device’s code first.'); return; }
  if (code === myId) { alert('That is your own code — you need the other device’s code.'); return; }
  if (!peer || peer.disconnected) { alert('Not online yet — wait a second and try again.'); return; }
  // v1.2.1: never start a second connect while one is in flight or a
  // connection already exists, and cool down repeats (4 s). Tapping
  // Connect twice, or the multi-send timer firing, used to spawn a new
  // DataConnection every time — the other side saw 5 incoming connects
  // in 2 seconds.
  if (conns.has(code)) {
    if (isUsable(code)) alert('Already connected to ' + code + '.');
    else log('Already connecting to ' + code + ' — waiting for the data channel…');
    return;
  }
  if (connectingPeers.has(code)) { log('Already connecting to ' + code + ' — waiting…'); return; }
  if (Date.now() - (lastConnectAttemptAt[code] || 0) < 4000) { log('Connect to ' + code + ' tried moments ago — waiting before retrying.'); return; }
  lastConnectAttempt = code;
  lastConnectAttemptAt[code] = Date.now();
  connectingPeers.add(code);
  log('Connecting to ' + code + '…');
  setStatus('Connecting to ' + code + '…');
  const c = peer.connect(code, { reliable: true });
  attachConn(c, true);
}

// Multi-send (feature 3): send to several contacts in turn.
// Live if a peer is online, queued if not; auto-advances to the next.
function startMultiSend(targets) {
  multiSendTargets = [...targets];
  if (multiSendTimer) clearInterval(multiSendTimer);
  multiSendTimer = setInterval(() => {
    if (!multiSendTargets.length) { clearInterval(multiSendTimer); multiSendTimer = null; return; }
    advanceMultiSend();
  }, 3000);
  advanceMultiSend();
}
async function advanceMultiSend() {
  // The 3 s timer, connection close/open handlers and the pump's
  // finally block can all call this at once; overlapping calls could
  // both pass the "done" check across the await below and shift()
  // twice, silently skipping a target. One advance at a time — the
  // timer re-triggers within 3 s.
  if (multiAdvancing) return;
  multiAdvancing = true;
  try {
    if (!multiSendTargets.length) return;
    const next = multiSendTargets[0];
    const c = getConn(next);
    if (c && c.open) {
      // Still sending to this peer? Check its outbox + live queue.
      const live = sendQueue.some((x) => x.target === next);
      let queued = 0;
      try { queued = (await idbGetAll()).filter((r) => r.to === next && (r.status === 'queued' || r.status === 'sending')).length; } catch (e) {}
      if (live || queued) { flushOutbox(next); return; }
      // Done with this peer — move on.
      multiSendTargets.shift();
      try { c.close(); } catch (e) {}
      log('Multi-send: finished ' + contactName(next) + ', moving to next…');
    }
    if (!multiSendTargets.length) return;
    const target = multiSendTargets[0];
    if (!getConn(target) || !getConn(target).open) {
      log('Multi-send: connecting to ' + contactName(target) + '…');
      connectTo(target);
    }
  } finally {
    multiAdvancing = false;
  }
}

// ---------- Receiving ----------
function onData(data, c) {
  if (data instanceof ArrayBuffer || (data && data.constructor === ArrayBuffer)) { onChunk(data, c); return; }
  if (data && data.byteLength !== undefined && typeof data !== 'string') { onChunk(data, c); return; }
  let msg = null;
  try { msg = typeof data === 'string' ? JSON.parse(data) : data; } catch (e) { return; }
  if (!msg || !msg.type) return;
  if (msg.type === 'folder-meta') onFolderMeta(msg, c);
  else if (msg.type === 'file-meta') onFileMeta(msg, c);
  else if (msg.type === 'file-accept') onFileAccepted(msg.id, msg.resumeFrom);
  else if (msg.type === 'file-decline') onFileDeclined(msg.id);
  else if (msg.type === 'file-cancel') onFileCancelled(msg.id);
  else if (msg.type === 'file-end') onFileEnd(msg.id, c);
  else if (msg.type === 'text') addMessage(msg.text, 'them');
  else if (msg.type === 'clipboard') onClipboard(msg, c);
  else if (msg.type === 'hello') onHello(msg, c);
  else if (msg.type === 'missed-notice') onMissedNotice(msg, c);
}

async function onHello(msg, c) {
  // Prefer the authenticated connection peer over the claimed `from` —
  // a connected peer must not be able to plant arbitrary contacts.
  const from = c ? c.peer : msg.from;
  if (!from) return;
  if (isEstablishedPeer(c)) await upsertContact(from, { lastSeen: Date.now() });
  log('Hello from ' + (msg.displayName || from));
}

async function onMissedNotice(msg, c) {
  if (!msg.items || !msg.items.length) return;
  const fromCode = c ? c.peer : (msg.from || '');
  const fromName = msg.displayName || contactName(fromCode) || fromCode;
  for (const it of msg.items) missed.push({ from: fromCode, fromName, name: it.name, size: it.size, at: it.queuedAt || Date.now() });
  await saveMissed();
  const names = msg.items.map((i) => i.name).join(', ');
  log(`Missed while you were offline: ${fromName} tried to send ${names}`, 'err');
  notify('Missed while you were offline', `${fromName} tried to send you: ${names}. ${msg.items.length === 1 ? 'It is' : 'They are'} sending now.`);
}

function onFolderMeta(msg, c) {
  if (!msg.folder) return;
  if (!folderGroups.has(msg.folder)) {
    folderGroups.set(msg.folder, { count: msg.count || 0, files: new Map(), el: null });
  }
  const g = folderGroups.get(msg.folder);
  g.count = msg.count || g.count;
  renderFolderGroup(msg.folder);
  log(`Incoming folder “${msg.folder}” — ${g.count} file(s)`);
}

function renderFolderGroup(folder) {
  const g = folderGroups.get(folder);
  if (!g) return;
  const list = $('folderList');
  clearEmpty(list);
  if (!g.el) {
    g.el = document.createElement('div');
    g.el.className = 'file-item';
    list.prepend(g.el);
  }
  const done = [...g.files.values()].filter((f) => f.done).length;
  g.el.innerHTML = `<div class="file-head"><span class="name">📁 ${escapeHtml(folder)}/</span><span class="meta">${done} / ${g.count || g.files.size} files</span></div>
    <div class="row-meta">${[...g.files.values()].map((f) => escapeHtml(f.path || f.name)).join('<br>') || 'Waiting for files…'}</div>
    <div class="row-actions"></div>`;
  const actions = g.el.querySelector('.row-actions');
  if (done > 0 && done === (g.count || done)) {
    const zipBtn = document.createElement('button');
    zipBtn.className = 'small'; zipBtn.textContent = 'Download folder as ZIP';
    zipBtn.setAttribute('aria-label', 'Download folder ' + folder + ' as ZIP');
    zipBtn.addEventListener('click', async () => {
      try {
        await ensureLib('lib/jszip.min.js');
        const zip = new JSZip();
        for (const f of g.files.values()) if (f.blob) zip.file(safeEntryPath(f.path || f.name), f.blob);
        const blob = await zip.generateAsync({ type: 'blob' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = safeDownloadName(folder) + '.zip'; a.click();
        log('Downloaded folder ' + folder + ' as ZIP', 'ok');
      } catch (e) { alert('Could not make the ZIP: ' + e.message); }
    });
    actions.appendChild(zipBtn);
  }
}

function onFileMeta(meta, c) {
  clearEmpty(recvList);
  const el = document.createElement('div');
  el.className = 'file-item offer';
  const pathLabel = meta.path && meta.path !== meta.name ? meta.path : meta.name;
  el.innerHTML = `<div class="file-head"><span class="name">📥 ${escapeHtml(pathLabel)}</span><span class="meta">${fmtBytes(meta.size)}</span></div>
    ${previewHtml(meta.preview, meta.name)}
    <div class="file-foot"><span class="st">Incoming file — preview above, then Accept to download</span><span class="pct"></span></div>
    <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Downloading ${escapeHtml(pathLabel)}"><div></div></div>
    <div style="margin-top:10px;display:flex;gap:8px">
      <button class="small accept" aria-label="Accept and download ${escapeHtml(pathLabel)}">Accept &amp; download</button>
      <button class="small ghost decline" aria-label="Decline ${escapeHtml(pathLabel)}">Decline</button>
    </div>`;
  recvList.prepend(el);
  const partial = partials.get(meta.id);
  const rec = {
    meta, chunks: partial ? partial.chunks : [], received: partial ? partial.received : 0,
    el, bar: el.querySelector('.bar > div'), barWrap: el.querySelector('.bar'),
    statusEl: el.querySelector('.st'), pctEl: el.querySelector('.pct'),
    accepted: false, done: false, fromPeer: c ? c.peer : '', lastSaved: partial ? partial.received : 0,
    _savedChunks: partial ? (partial.persistedChunks || 0) : 0, _savedBatches: partial ? (partial.batchesSaved || 0) : 0
  };
  if (partial) {
    rec.bar.style.width = Math.min(100, (rec.received / meta.size) * 100).toFixed(1) + '%';
    rec.pctEl.textContent = `Resumable — ${fmtBytes(rec.received)} / ${fmtBytes(meta.size)} already received`;
    rec.statusEl.textContent = 'Accept to resume from where it stopped';
  }
  incoming.set(meta.id, rec);
  if (meta.folder) {
    if (!folderGroups.has(meta.folder)) folderGroups.set(meta.folder, { count: 0, files: new Map(), el: null });
    folderGroups.get(meta.folder).files.set(meta.path || meta.name, { name: meta.name, path: meta.path, done: false, blob: null });
    renderFolderGroup(meta.folder);
  }
  log(`Incoming file: ${meta.name} (${fmtBytes(meta.size)})${partial ? ' — resumable from ' + fmtBytes(partial.received) : ''}`);
  el.querySelector('.accept').addEventListener('click', () => {
    acceptFile(meta.id);
    // The user's explicit Accept is the trust decision for a new device:
    // adding them here makes later files from them auto-accept, like any
    // contact. (Auto-accept paths call acceptFile directly, with no tap.)
    if (rec.fromPeer) upsertContact(rec.fromPeer, { lastSeen: Date.now() }).catch(() => {});
  });
  el.querySelector('.decline').addEventListener('click', () => {
    const peerCode = rec.fromPeer;
    if (peerCode) sendTo(peerCode, { type: 'file-decline', id: meta.id });
    partials.delete(meta.id);
    partialDelete(meta.id).catch(() => {});
    incoming.delete(meta.id);
    el.remove();
    log('Declined ' + meta.name);
    addHistory({ direction: 'received', name: meta.name, size: meta.size, peer: peerCode, peerName: contactName(peerCode), status: 'declined', fileId: meta.id, path: meta.path });
  });
  // v1.3: any contact is trusted, so files from a contact always
  // auto-accept. The checkbox only covers devices that aren't contacts.
  const sender = c ? getContact(c.peer) : null;
  if ($('autoAccept').checked || sender) acceptFile(meta.id);
}

function acceptFile(id) {
  const rec = incoming.get(id);
  if (!rec || rec.accepted) return;
  rec.accepted = true;
  rec.el.classList.remove('offer');
  const acc = rec.el.querySelector('.accept'); if (acc) acc.remove();
  const dec = rec.el.querySelector('.decline'); if (dec) dec.remove();
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'small danger'; cancelBtn.textContent = 'Cancel';
  cancelBtn.setAttribute('aria-label', 'Cancel download of ' + rec.meta.name);
  cancelBtn.style.marginTop = '10px';
  cancelBtn.addEventListener('click', () => {
    if (rec.fromPeer) sendTo(rec.fromPeer, { type: 'file-cancel', id });
    partials.delete(id);
    partialDelete(id).catch(() => {});
    incoming.delete(id);
    rec.el.remove();
    log('Cancelled download of ' + rec.meta.name);
  });
  rec.el.appendChild(cancelBtn);
  rec.statusEl.textContent = rec.received > 0 ? `Resuming… ${fmtBytes(rec.received)} already here` : 'Downloading… keep this tab open';
  if (rec.fromPeer) sendTo(rec.fromPeer, { type: 'file-accept', id, resumeFrom: rec.received || 0 });
  log('Accepted ' + rec.meta.name + (rec.received ? ' — resuming from ' + fmtBytes(rec.received) : ''));
}

function onChunk(buf, c) {
  let rec = null;
  for (const r of incoming.values()) { if (r.accepted && !r.done && (!c || r.fromPeer === c.peer)) { rec = r; break; } }
  if (!rec) return;
  let bytes = buf instanceof ArrayBuffer ? buf : buf.buffer ? buf.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf;
  // Never store more than the offered size: an overrunning sender (buggy
  // or hostile) must not grow the assembled blob / IDB partial without
  // bound beyond what was declared. Honest pumps slice exactly the file,
  // so this never trims a legitimate transfer.
  const limit = Number(rec.meta ? rec.meta.size : NaN);
  if (!Number.isFinite(limit) || limit < 0) return;
  const remaining = limit - rec.received;
  if (remaining <= 0) return;
  if (bytes.byteLength > remaining) bytes = bytes.slice(0, remaining);
  rec.chunks.push(bytes);
  rec.received += bytes.byteLength;
  paintProgress(rec, rec.received, rec.meta.size);
  if (rec.received - (rec.lastSaved || 0) >= 1024 * 1024) { rec.lastSaved = rec.received; savePartial(rec.meta.id); }
}

async function onFileEnd(id, c) {
  const rec = incoming.get(id);
  if (!rec) return;
  rec.done = true;
  const blob = new Blob(rec.chunks, { type: rec.meta.mime || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  receivedBlobs.set(id, { url, name: rec.meta.name, mime: rec.meta.mime });
  partials.delete(id);
  try { await partialDelete(id); } catch (e) {}
  // SHA-256 verification (feature 2)
  let verified = null;
  if (rec.meta.sha256) {
    const actual = await sha256Hex(blob);
    verified = actual && actual.toLowerCase() === String(rec.meta.sha256).toLowerCase();
  }
  rec.bar.style.width = '100%';
  if (rec.barWrap) rec.barWrap.setAttribute('aria-valuenow', '100');
  rec.barWrap.classList.add('done');
  rec.statusEl.textContent = 'Complete ✓ — downloaded' + (verified === true ? ' · checksum verified' : verified === false ? ' · ⚠ checksum mismatch — re-send it' : '');
  rec.pctEl.textContent = fmtBytes(rec.meta.size);
  const btn = document.createElement('button');
  btn.className = 'small'; btn.textContent = 'Save again'; btn.style.marginTop = '10px';
  btn.setAttribute('aria-label', 'Save ' + rec.meta.name + ' again');
  btn.addEventListener('click', () => { const a = document.createElement('a'); a.href = url; a.download = safeDownloadName(rec.meta.name); a.click(); });
  rec.el.appendChild(btn);
  // In-place preview after download (feature 8)
  const prev = document.createElement('div');
  prev.className = 'preview';
  const mMime = typeof rec.meta.mime === 'string' ? rec.meta.mime : '';
  if (mMime.startsWith('image/')) prev.innerHTML = `<img src="${url}" alt="${escapeHtml(rec.meta.name)}">`;
  else if (mMime.startsWith('video/')) prev.innerHTML = `<video controls aria-label="Received video: ${escapeHtml(rec.meta.name)}" src="${url}"></video>`;
  else if (mMime.startsWith('audio/')) prev.innerHTML = `<audio controls aria-label="Received audio: ${escapeHtml(rec.meta.name)}" src="${url}"></audio>`;
  else if (mMime.startsWith('text/')) {
    try { const t = await blob.slice(0, 2000).text(); prev.innerHTML = `<pre>${escapeHtml(t)}</pre>`; } catch (e) {}
  }
  if (prev.innerHTML) rec.el.appendChild(prev);
  if (rec.meta.folder && folderGroups.has(rec.meta.folder)) {
    const g = folderGroups.get(rec.meta.folder);
    const f = g.files.get(rec.meta.path || rec.meta.name);
    if (f) { f.done = true; f.blob = blob; }
    renderFolderGroup(rec.meta.folder);
  }
  const a = document.createElement('a');
  a.href = url; a.download = safeDownloadName(rec.meta.name);
  document.body.appendChild(a); a.click(); a.remove();
  log(`Received complete: ${rec.meta.name} (${fmtBytes(rec.meta.size)})${verified === true ? ' · checksum verified' : verified === false ? ' · CHECKSUM MISMATCH' : ''}`, verified === false ? 'err' : 'ok');
  const fromName = rec.fromPeer ? contactName(rec.fromPeer) : 'LeoShare';
  notify('File received', `${rec.meta.name} (${fmtBytes(rec.meta.size)}) from ${fromName} — downloaded${verified === true ? ' · verified' : ''}.`);
  addHistory({ direction: 'received', name: rec.meta.name, size: rec.meta.size, peer: rec.fromPeer, peerName: fromName, status: 'complete', fileId: id, path: rec.meta.path, shaVerified: verified });
  renderHistory();
}

// ---------- Sending ----------
function addSendControls(el, itemId, fileName) {
  const wrap = el.querySelector('.row-actions') || (() => { const d = document.createElement('div'); d.className = 'row-actions'; el.appendChild(d); return d; })();
  const pauseBtn = document.createElement('button');
  pauseBtn.className = 'small ghost'; pauseBtn.textContent = 'Pause';
  pauseBtn.setAttribute('aria-label', 'Pause sending ' + (fileName || 'file'));
  pauseBtn.addEventListener('click', () => {
    const item = sendQueue.find((x) => x.id === itemId);
    if (!item) return;
    item.paused = !item.paused;
    pauseBtn.textContent = item.paused ? 'Resume' : 'Pause';
    pauseBtn.setAttribute('aria-label', (item.paused ? 'Resume sending ' : 'Pause sending ') + (item.fileName || item.file.name));
    item.statusEl.textContent = item.paused ? 'Paused — tap Resume to continue' : 'Sending…';
    log((item.paused ? 'Paused ' : 'Resumed ') + (item.fileName || item.file.name));
    if (!item.paused) pumpSendQueue();
  });
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'small danger'; cancelBtn.textContent = 'Cancel';
  cancelBtn.setAttribute('aria-label', 'Cancel sending ' + (fileName || 'file'));
  cancelBtn.addEventListener('click', async () => { await cancelSend(itemId, true); });
  wrap.appendChild(pauseBtn);
  wrap.appendChild(cancelBtn);
}

async function cancelSend(itemId, byUser) {
  const item = sendQueue.find((x) => x.id === itemId);
  if (!item) return;
  item.cancelled = true;
  if (item.target) sendTo(item.target, { type: 'file-cancel', id: itemId });
  item.statusEl.textContent = 'Cancelled.';
  if (item.outboxId) { try { await idbDelete(item.outboxId); } catch (e) {} renderOutbox(); }
  sendQueue = sendQueue.filter((x) => x.id !== itemId);
  addHistory({ direction: 'sent', name: item.fileName || item.file.name, size: item.file.size, peer: item.target, peerName: contactName(item.target), status: 'cancelled', fileId: itemId, path: item.path });
  log('Cancelled send of ' + (item.fileName || item.file.name));
  if (byUser) notify('Send cancelled', (item.fileName || item.file.name) + ' was cancelled.');
  pumpSendQueue();
}

function onFileCancelled(id) {
  const item = sendQueue.find((x) => x.id === id);
  if (!item) return;
  // Stop the pump loop for this item — it checks `cancelled` every
  // chunk. Without this it kept sending the cancelled file's bytes
  // into the receiver's next open download slot.
  item.cancelled = true;
  item.statusEl.textContent = 'Cancelled by the other device.';
  log('Other side cancelled ' + (item.fileName || item.file.name), 'err');
  if (item.outboxId) { idbDelete(item.outboxId).then(() => renderOutbox()).catch(() => {}); }
  sendQueue = sendQueue.filter((x) => x.id !== id);
  // Do not reset `sending` here — if the pump is mid-file on another
  // item, resetting it would start a second concurrent pump loop.
  // The running loop's finally block owns the flag and advances.
  pumpSendQueue();
}

async function queueFiles(entries) {
  // entries: [{file, path, folder}]
  const multi = [...document.querySelectorAll('#multiSendList input:checked')].map((i) => normaliseCode(i.value)).filter(Boolean);
  const selected = ($('sendToSelect').value || '').trim();
  const typed = normaliseCode($('peerInput').value);
  const livePeers = [...conns.keys()].filter((k) => conns.get(k).open);
  // "Send again…" sets pendingResendTarget and immediately opens the
  // file picker, so it is the intent for this pick — it must beat the
  // (usually stale) code still sitting in the inputs. Always consume
  // it here so it cannot leak into a later, unrelated send.
  const resendTarget = pendingResendTarget ? normaliseCode(pendingResendTarget) : '';
  pendingResendTarget = null;
  let targets = [];
  if (resendTarget) targets = [resendTarget];
  else if (multi.length) targets = multi;
  else if (selected) targets = [normaliseCode(selected)];
  else if (typed) targets = [typed];
  else if (livePeers.length === 1) targets = livePeers;
  else if (livePeers.length > 1) targets = livePeers.slice(0, 1);

  if (!targets.length) {
    alert('Pick a recipient first — enter their code above, tick a contact in “Send to” / multi-send, or connect to a device, then drop the file again.');
    return;
  }
  // Folder announcement for the receiver (feature 1)
  const folders = [...new Set(entries.map((e) => e.folder).filter(Boolean))];
  for (const target of targets) {
    // v1.2.1: if a connection is in flight, WAIT for its data channel
    // to open before deciding the peer is "offline". v1.2 queued the
    // file immediately when .open was still false, even though the UI
    // already said Connected.
    let isLive = isUsable(target);
    if (!isLive && (conns.has(target) || connectingPeers.has(target))) {
      log('Waiting for the data channel to ' + contactName(target) + ' to open…');
      isLive = await waitForOpen(target, WAIT_OPEN_MS);
    }
    if (!isLive && !conns.has(target) && !connectingPeers.has(target)) {
      log('Connecting to ' + contactName(target) + ' to deliver…');
      connectTo(target);
      isLive = await waitForOpen(target, WAIT_OPEN_MS);
    }
    if (isLive) {
      const c = getConn(target);
      if (folders.length) {
        for (const folder of folders) {
          const files = entries.filter((e) => e.folder === folder);
          try { c.send({ type: 'folder-meta', folder, count: files.length, files: files.map((e) => ({ name: e.file.name, path: e.path, size: e.file.size })) }); } catch (e) {}
        }
      }
      await sendLive(entries, target);
    } else {
      await queueOffline(entries, target);
    }
  }
  // Only start the multi-send march when multi was the chosen route —
  // a history "Send again…" pick must not also set off connections to
  // every ticked contact.
  if (multi.length > 1 && !resendTarget) startMultiSend(multi);
}

async function sendLive(entries, target) {
  const c = getConn(target);
  if (!c || !c.open) { await queueOffline(entries, target); return; }
  clearEmpty(sendList);
  for (const e of entries) {
    const f = e.file;
    const id = 'f-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const preview = await makePreview(f);
    const sha256 = await sha256Hex(f);
    const el = document.createElement('div');
    el.className = 'file-item';
    const label = e.path && e.path !== f.name ? e.path : f.name;
    el.innerHTML = `<div class="file-head"><span class="name">📤 ${escapeHtml(label)}</span><span class="meta">${fmtBytes(f.size)}</span></div>
      <div class="file-foot"><span class="st">Hashing &amp; preparing…</span><span class="pct"></span></div>
      <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Sending ${escapeHtml(label)}"><div></div></div>
      <div class="row-actions"></div>`;
    sendList.prepend(el);
    addSendControls(el, id, f.name);
    const item = {
      id, target, file: f, fileName: f.name, path: e.path || f.name, folder: e.folder || '',
      preview, sha256,
      el, bar: el.querySelector('.bar > div'), barWrap: el.querySelector('.bar'),
      statusEl: el.querySelector('.st'), pctEl: el.querySelector('.pct'),
      accepted: false, sent: 0, paused: false
    };
    sendQueue.push(item);
    item.statusEl.textContent = 'Waiting for the other side to accept…';
    c.send({ type: 'file-meta', id, name: f.name, size: f.size, mime: f.type || 'application/octet-stream', path: item.path, folder: item.folder, sha256, preview });
    log(`Offered ${f.name} (${fmtBytes(f.size)}) to ${contactName(target)} — waiting for accept…`);
  }
  pumpSendQueue();
}

function onFileAccepted(id, resumeFrom) {
  const item = sendQueue.find((x) => x.id === id);
  if (!item) return;
  item.accepted = true;
  if (resumeFrom && resumeFrom > 0) {
    // Cap at the file size: if the receiver already holds every byte
    // (file-end was lost), the pump sends only file-end instead of
    // re-sending the whole file into its existing partial.
    item.sent = Math.min(resumeFrom, item.file.size);
    log('Resuming ' + (item.fileName || item.file.name) + ' from ' + fmtBytes(resumeFrom));
  }
  item.statusEl.textContent = 'Sending…';
  log('Other side accepted ' + (item.fileName || item.file.name));
  pumpSendQueue();
}
async function onFileDeclined(id) {
  const item = sendQueue.find((x) => x.id === id);
  if (!item) return;
  item.statusEl.textContent = 'Declined by the other device.';
  log('Other side declined ' + (item.fileName || item.file.name), 'err');
  notify('File declined', (item.fileName || item.file.name) + ' was declined by the other device.');
  addHistory({ direction: 'sent', name: item.fileName || item.file.name, size: item.file.size, peer: item.target, peerName: contactName(item.target), status: 'declined', fileId: id, path: item.path });
  if (item.outboxId) {
    try { const rec = await idbGet(item.outboxId); if (rec) await idbPut({ ...rec, status: 'declined' }); } catch (e) {}
    renderOutbox();
  }
  sendQueue = sendQueue.filter((x) => x.id !== id);
  // No `sending = false` here either (see onFileCancelled): if another
  // file is mid-pump, resetting the flag would start a second loop
  // sending the same item's slices twice.
  pumpSendQueue();
}

async function pumpSendQueue() {
  if (sending) return;
  // One byte stream per peer at a time: never start another file to a
  // peer that already has a partly-sent item (e.g. paused mid-file) —
  // the receiver appends chunks to its first open download for that
  // peer, so interleaving would corrupt both files.
  const item = sendQueue.find((x) => x.accepted && !x.paused && !x.cancelled && getConn(x.target) && getConn(x.target).open
    && !sendQueue.some((y) => y !== x && y.target === x.target && y.sent > 0 && !y.cancelled));
  if (!item) return;
  sending = true;
  const c = getConn(item.target);
  const f = item.file;
  const displayName = item.fileName || f.name;
  const start = Date.now();
  const sessionSentStart = item.sent; // resumed bytes are not this session's speed
  let ok = false;
  try {
    for (let offset = item.sent; offset < f.size; offset += CHUNK) {
      if (item.paused || item.cancelled) break;
      if (!getConn(item.target) || !getConn(item.target).open) throw new Error('Connection lost');
      const slice = f.slice(offset, offset + CHUNK);
      const buf = await slice.arrayBuffer();
      let waited = 0;
      const dcConn = getConn(item.target);
      const dc = dcConn && dcConn.dataChannel;
      while (dc && dc.bufferedAmount > 1024 * 1024 && waited < 30000) {
        await new Promise((r) => setTimeout(r, 50));
        waited += 50;
      }
      if (item.paused || item.cancelled) break;
      const cur = getConn(item.target);
      if (!cur || !cur.open) throw new Error('Connection lost');
      cur.send(buf);
      item.sent += buf.byteLength;
      const elapsed = (Date.now() - start) / 1000;
      const speed = elapsed > 0 ? (item.sent - sessionSentStart) / elapsed : 0;
      paintProgress(item, item.sent, f.size, ' · ' + fmtSpeed(speed));
      if (offset % (CHUNK * 20) === 0) await new Promise((r) => setTimeout(r, 0));
    }
    if (item.paused) { item.statusEl.textContent = 'Paused — tap Resume to continue'; return; }
    if (item.cancelled) return;
    if (item.sent < f.size) throw new Error('Connection lost');
    const endConn = getConn(item.target);
    if (!endConn || !endConn.open) throw new Error('Connection lost');
    endConn.send({ type: 'file-end', id: item.id });
    item.bar.style.width = '100%';
    if (item.barWrap) item.barWrap.setAttribute('aria-valuenow', '100');
    item.barWrap.classList.add('done');
    item.statusEl.textContent = 'Sent ✓';
    item.pctEl.textContent = fmtBytes(f.size);
    log(`Sent complete: ${displayName} (${fmtBytes(f.size)})`, 'ok');
    ok = true;
    addHistory({ direction: 'sent', name: displayName, size: f.size, peer: item.target, peerName: contactName(item.target), status: 'complete', fileId: item.id, path: item.path });
    if (item.outboxId) {
      await idbDelete(item.outboxId);
      await renderOutbox();
      notify('Delivered to ' + contactName(item.target), `${displayName} (${fmtBytes(f.size)}) was delivered.`);
    }
  } catch (e) {
    if (item.paused || item.cancelled) return;
    item.statusEl.textContent = 'Failed: ' + (e.message || e) + (item.outboxId ? ' — back in queue, will retry when they come online.' : ' — accept again to resume from ' + fmtBytes(item.sent));
    log('Send failed for ' + displayName + ': ' + (e.message || e), 'err');
    addHistory({ direction: 'sent', name: displayName, size: f.size, peer: item.target, peerName: contactName(item.target), status: 'failed', fileId: item.id, path: item.path });
    if (item.outboxId) {
      try { const rec = await idbGet(item.outboxId); if (rec) await idbPut({ ...rec, status: 'queued' }); } catch (err) {}
      await renderOutbox();
      notify('Send paused', displayName + ' is back in the queue — it will retry when the other device comes online.');
    }
  } finally {
    if (ok || item.cancelled || !item.paused) {
      // Only remove completed / cancelled / failed items; paused items stay.
      if (ok || item.cancelled || item.statusEl.textContent.startsWith('Failed')) {
        sendQueue = sendQueue.filter((x) => x.id !== item.id);
      }
    }
    sending = false;
    if (!item.paused) pumpSendQueue();
    advanceMultiSend();
  }
}

// ---------- Clipboard (feature 4) ----------
async function sendClipboardText(text, target) {
  text = (text || '').trim();
  if (!text) { alert('Type some text or a link first.'); return; }
  const targetCode = target ? normaliseCode(target) : ($('sendToSelect').value ? normaliseCode($('sendToSelect').value) : (conn ? conn.peer : ''));
  if (!targetCode) { alert('Not connected — connect to a device first, or the text will be kept in the box.'); return; }
  // v1.2.1: same wait-for-open as files — a connecting peer is not offline.
  let c = getConn(targetCode);
  if (c && !c.open) {
    log('Waiting for the data channel to ' + contactName(targetCode) + ' to open for clipboard…');
    if (await waitForOpen(targetCode, WAIT_OPEN_MS)) c = getConn(targetCode);
  }
  if (!c) {
    log('Connecting to ' + contactName(targetCode) + ' to send clipboard…');
    connectTo(targetCode);
    if (await waitForOpen(targetCode, WAIT_OPEN_MS)) c = getConn(targetCode);
  }
  if (!c || !c.open) {
    pendingClipboard = { text, target: targetCode };
    notify(contactName(targetCode) + ' is offline', 'Your text will send when they come online.');
    log('Clipboard text held for ' + contactName(targetCode) + ' (offline).');
    return;
  }
  c.send({ type: 'clipboard', text, from: myId, displayName: myDisplayName, at: Date.now() });
  await addClipHistory({ direction: 'sent', text, peer: targetCode, peerName: contactName(targetCode) });
  log('Sent clipboard text to ' + contactName(targetCode), 'ok');
  notify('Clipboard sent', 'Text sent to ' + contactName(targetCode) + '.');
}

async function onClipboard(msg, c) {
  const text = typeof msg.text === 'string' ? msg.text : '';
  if (!text) return;
  const peerCode = c ? c.peer : (msg.from || '');
  const fromName = msg.displayName || contactName(peerCode) || peerCode;
  await addClipHistory({ direction: 'received', text, peer: peerCode, peerName: fromName });
  $('clipText').value = text;
  log('Clipboard received from ' + fromName + ': ' + text.slice(0, 80), 'ok');
  notify('Clipboard from ' + fromName, text.slice(0, 120));
  // Only an established peer (a contact, or a connection the user started)
  // may overwrite the local clipboard. A new inbound device's text still
  // lands in the box/history above, ready for its Copy button.
  if (isEstablishedPeer(c)) {
    try { await navigator.clipboard.writeText(text); log('Copied received text to this clipboard.'); } catch (e) { /* needs a gesture — the Copy button covers it */ }
  } else {
    log('Clipboard text from a device that is not a contact yet — left in the box above; press Copy to copy it.');
  }
}

async function consumePendingSend() {
  try {
    const data = await chrome.storage.local.get('leoSharePendingSend');
    const p = data.leoSharePendingSend;
    if (!p) return;
    await chrome.storage.local.remove('leoSharePendingSend');
    if (p.text) {
      $('clipText').value = p.text;
      log('Right-click send received: ' + p.kind + ' — ' + String(p.text).slice(0, 80));
      const target = p.target && p.target !== 'pick' && p.target !== 'connected' ? p.target : '';
      if (target) {
        pendingClipboard = { text: p.text, target };
        connectTo(target);
      } else if (conn) {
        sendClipboardText(p.text, conn.peer);
      } else {
        pendingClipboard = { text: p.text, target: 'connected' };
        alert('Right-click content is in the Clipboard box below — connect to a device, then tap “Send clipboard to device”.');
      }
    }
  } catch (e) {}
}

// ---------- Messages ----------
function addMessage(text, who) {
  const div = document.createElement('div');
  div.className = who;
  div.textContent = (who === 'me' ? 'You: ' : 'Them: ') + text;
  const list = $('messages');
  list.appendChild(div);
  // Same unbounded-panel cap as the activity log: a chatty peer (or a
  // long session) must not grow this list without limit.
  while (list.children && list.children.length > MAX_LOG_LINES) list.children[0].remove();
}
function sendText() {
  const v = $('msgInput').value.trim();
  if (!v) return;
  // Chat goes to the selected contact. Never fall back to another
  // connected peer — that would silently misroute the message.
  const selConn = selectedContact ? getConn(selectedContact) : null;
  const targetConn = selectedContact ? (selConn && selConn.open ? selConn : null) : conn;
  if (!targetConn || !targetConn.open) { alert('Not connected yet — tap a contact above first.'); return; }
  targetConn.send({ type: 'text', text: v });
  addMessage(v, 'me');
  $('msgInput').value = '';
}

// ---------- QR (feature 7) ----------
const libPromises = {};
// qrcode / JSZip / jsQR are only needed when the user actually shows
// or scans a QR or downloads a folder ZIP, so they load on demand
// instead of being downloaded and parsed on every tab open (375 KB
// combined; jsQR alone is an unminified 257 KB).
function ensureLib(src) {
  if (!libPromises[src]) {
    libPromises[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }
  return libPromises[src];
}
async function showQr() {
  try {
    await ensureLib('lib/qrcode.min.js');
    const box = $('qrBox');
    const payload = 'leoshare://' + myId + (myDisplayName ? '?name=' + encodeURIComponent(myDisplayName) : '');
    const qr = qrcode(0, 'M');
    qr.addData(payload);
    qr.make();
    box.innerHTML = qr.createImgTag(5, 8);
    const qrImg = box.querySelector('img');
    if (qrImg) qrImg.alt = 'LeoShare QR code for ' + myId;
    box.style.display = 'block';
    $('qrHint').style.display = 'block';
    $('qrHint').textContent = 'Point the other device’s camera at this QR, or scan their QR with “Scan QR” — it fills in their code. QR contains: ' + payload;
    log('QR shown for ' + myId);
  } catch (e) { alert('Could not make the QR code: ' + e.message); }
}
async function startScan() {
  if (scanStream) return; // already scanning — a second click would leak a stream
  try {
    await ensureLib('lib/jsqr.js');
    const video = $('scanVideo');
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = scanStream;
    await video.play();
    video.style.display = 'block';
    $('scanActions').style.display = 'flex';
    const canvas = document.createElement('canvas');
    scanTimer = setInterval(() => {
      if (!video.videoWidth || document.hidden) return;
      // Decode at <=640px on the long side: a full 1080p frame is 9x
      // the pixels of a 640-wide frame to copy + jsQR every 300 ms,
      // for the same screen-displayed QR code.
      const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(img.data, img.width, img.height);
      if (code && code.data) {
        const m = String(code.data).match(/leo-[a-z0-9]{6}/i);
        if (m) {
          stopScan();
          $('peerInput').value = m[0].toLowerCase();
          log('QR scanned: ' + m[0], 'ok');
          notify('QR scanned', 'Found device ' + m[0] + ' — tap Connect.');
        }
      }
    }, 300);
  } catch (e) { stopScan(); alert('Could not start QR scanning — allow camera permission, or type the code instead. (' + e.message + ')'); }
}
function stopScan() {
  if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
  if (scanStream) { scanStream.getTracks().forEach((t) => t.stop()); scanStream = null; }
  $('scanVideo').srcObject = null;
  $('scanVideo').style.display = 'none';
  $('scanActions').style.display = 'none';
}

// ---------- Wiring ----------
document.addEventListener('DOMContentLoaded', () => {
  initPeer();
  // Right-click "Send with LeoShare" while this tab is already open:
  // the background worker stores a pending send and focuses this tab,
  // so pick it up here too (initPeer only runs once, at load).
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.leoSharePendingSend && changes.leoSharePendingSend.newValue) consumePendingSend();
  });

  $('connectBtn').addEventListener('click', () => connectTo($('peerInput').value));
  $('peerInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') connectTo($('peerInput').value); });
  // Choosing a recipient in "Send to" must stick: without this listener
  // the next renderContacts() (every hello/connect upsert) reset the
  // dropdown to selectedContact, silently undoing the user's pick.
  $('sendToSelect').addEventListener('change', () => {
    const code = normaliseCode($('sendToSelect').value);
    selectedContact = code || null;
    if (code) $('peerInput').value = code;
    renderContacts();
  });
  $('disconnectBtn').addEventListener('click', () => {
    if (conn) conn.close();
    // If other peers are still connected, primary switches in the close handler.
    if (!conns.size) {
      $('connectBtn').disabled = false;
      $('disconnectBtn').disabled = true;
      setStatus('Online — ready. Paste the other device’s code to connect, or tap a contact.', true);
    }
  });
  $('copyBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText(myId);
    $('copyBtn').textContent = 'Copied ✓';
    setTimeout(() => { $('copyBtn').textContent = 'Copy code'; }, 2000);
  });
  $('newIdBtn').addEventListener('click', async () => {
    if (!confirm('Get a fresh device code? The old code will stop working — update it in your contacts.')) return;
    if (peer) peer.destroy();
    await chrome.storage.local.remove('leoShareId');
    location.reload();
  });
  $('showQrBtn').addEventListener('click', showQr);
  $('scanQrBtn').addEventListener('click', startScan);
  $('stopScanBtn').addEventListener('click', stopScan);
  $('displayName').addEventListener('change', async () => {
    myDisplayName = $('displayName').value.trim();
    await chrome.storage.local.set({ leoShareDisplayName: myDisplayName });
  });
  $('autoAccept').addEventListener('change', async () => {
    await chrome.storage.local.set({ leoShareAutoAccept: $('autoAccept').checked });
  });

  $('addContactBtn').addEventListener('click', async () => {
    const code = normaliseCode($('newContactCode').value);
    if (!code) { alert('Enter a device code first, e.g. leo-abc123.'); return; }
    if (code === myId) { alert('That is your own code.'); return; }
    const name = $('newContactName').value.trim() || code;
    await upsertContact(code, { name });
    $('newContactCode').value = ''; $('newContactName').value = '';
    log('Added contact ' + name + ' (' + code + ').');
    selectContact(code);
  });
  $('activeChatBtn').addEventListener('click', () => { if (selectedContact) selectContact(selectedContact, 'chat'); });
  $('activeFileBtn').addEventListener('click', () => { if (selectedContact) selectContact(selectedContact, 'file'); });
  $('activeClipBtn').addEventListener('click', () => { if (selectedContact) selectContact(selectedContact, 'clip'); });

  // Relay (TURN) settings — saved only on this browser. A change needs
  // a reload to take effect, because the Peer is built once at startup.
  (async () => {
    try {
      const data = await chrome.storage.local.get('leoShareTurn');
      const t = data.leoShareTurn;
      if (t) {
        $('turnUrl').value = t.url || '';
        $('turnUser').value = t.username || '';
        $('turnPass').value = t.password || '';
        $('turnStatus').textContent = 'Relay: custom TURN (' + (t.url || '') + ')';
      }
    } catch (e) {}
  })();
  $('saveTurnBtn').addEventListener('click', async () => {
    const url = $('turnUrl').value.trim();
    const username = $('turnUser').value.trim();
    const password = $('turnPass').value;
    if (!url || !username) { alert('Enter the TURN server and username first — e.g. turn:global.relay.metered.ca:80 and the username Metered gave you.'); return; }
    if (!/^(turn|turns|stun):/i.test(url)) { alert('The TURN server must start with turn:, turns: or stun: — e.g. turn:global.relay.metered.ca:80'); return; }
    await chrome.storage.local.set({ leoShareTurn: { url, username, password } });
    $('turnStatus').textContent = 'Relay: custom TURN saved — reload this tab to use it.';
    log('Custom TURN saved (' + url + '). Reload the tab for it to take effect.');
  });
  $('clearTurnBtn').addEventListener('click', async () => {
    await chrome.storage.local.remove('leoShareTurn');
    $('turnUrl').value = ''; $('turnUser').value = ''; $('turnPass').value = '';
    $('turnStatus').textContent = 'Relay: shared demo relays — reload this tab to use it.';
    log('Custom TURN cleared — back to the shared demo relays. Reload the tab.');
  });

  $('flushBtn').addEventListener('click', async () => {
    const openPeers = [...conns.values()].filter((c) => c.open).map((c) => c.peer);
    if (!openPeers.length) { alert('Not connected — connect to the recipient first, then queued files send automatically.'); return; }
    for (const p of openPeers) await flushOutbox(p);
  });
  $('clearDeliveredBtn').addEventListener('click', async () => {
    const all = await idbGetAll();
    for (const r of all) if (r.status === 'delivered' || r.status === 'declined') await idbDelete(r.id);
    await renderOutbox();
  });
  $('clearMissedBtn').addEventListener('click', async () => { missed = []; await saveMissed(); });
  $('clearHistoryBtn').addEventListener('click', async () => {
    history = []; await chrome.storage.local.set({ leoShareHistory: [] }); renderHistory();
  });
  $('historySearch').addEventListener('input', renderHistory);
  $('historyFilter').addEventListener('change', renderHistory);

  const dz = $('dropZone'), fi = $('fileInput'), fo = $('folderInput');
  $('chooseFilesBtn').addEventListener('click', () => fi.click());
  $('chooseFolderBtn').addEventListener('click', () => fo.click());
  dz.addEventListener('click', () => fi.click());
  // The drop zone is focusable (tabindex/role in transfer.html), so
  // Enter/Space must activate it like a click for keyboard users.
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
  fi.addEventListener('change', async () => {
    if (fi.files.length) {
      const entries = [...fi.files].map((f) => ({ file: f, path: f.name, folder: '' }));
      await queueFiles(entries);
    }
    fi.value = '';
  });
  fo.addEventListener('change', async () => {
    if (fo.files.length) await queueFiles(await filesFromFolderInput(fo));
    fo.value = '';
  });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault(); dz.classList.remove('over');
    // Chrome reports an empty .files list for a dropped folder — the
    // entries only exist on .items (webkitGetAsEntry), which
    // filesFromDataTransfer walks. Guarding on .files aborted folder drops.
    const hasFiles = e.dataTransfer.files.length || [...e.dataTransfer.items].some((i) => i.kind === 'file');
    if (hasFiles) await queueFiles(await filesFromDataTransfer(e.dataTransfer));
  });

  $('sendClipBtn').addEventListener('click', () => sendClipboardText($('clipText').value));
  $('pasteClipBtn').addEventListener('click', async () => {
    try { $('clipText').value = await navigator.clipboard.readText(); }
    catch (e) { alert('Chrome blocked reading the clipboard here — paste into the box with Ctrl+V instead.'); }
  });
  $('sendTabBtn').addEventListener('click', async () => {
    try {
      const tabs = await chrome.tabs.query({});
      const other = tabs.filter((t) => t.url && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('chrome://'))
        .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
      if (!other) { alert('No other tab found to send.'); return; }
      $('clipText').value = other.url;
      await sendClipboardText(other.url);
    } catch (e) { alert('Could not read tabs: ' + e.message); }
  });

  $('sendMsgBtn').addEventListener('click', sendText);
  $('msgInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendText(); });

        log('LeoShare v1.6 ready. Demo relays are now staticauth + freeturn (free/free) — plus your own TURN in the Relay card if both demo relays refuse.');
});
