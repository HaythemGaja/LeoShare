// LeoShare regression tests — run with: node tests/run-tests.js
// No dependencies. Loads transfer.js / popup.js in a vm with DOM and
// chrome.* stubs (neither file runs init logic at load time; the
// DOMContentLoaded wiring is captured, not fired) and exercises the
// pure helpers. A small set of source-level checks pin DOM-wiring
// fixes that cannot run without a browser; those are labelled
// "source:" and browser end-to-end behaviour remains unverified.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.join(__dirname, '..');
let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL - ' + name + ': ' + e.message); }
}
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL - ' + name + ': ' + e.message); }
}

function elStub() {
  return {
    addEventListener() {}, style: {}, textContent: '', value: '', checked: false,
    querySelector() { return elStub(); }, querySelectorAll() { return []; },
    appendChild() {}, prepend() {}, remove() {}, click() {}, focus() {},
    setAttribute() {}, getAttribute() { return null; }, classList: { add() {}, remove() {} }
  };
}
function loadApp(file, exportCode) {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  const listeners = {};
  const sandbox = {
    console, crypto, URL, Uint8Array, Set, Map, Promise, Date, Math, JSON, String, Number, Array, Object, RegExp,
    document: {
      getElementById() { return elStub(); },
      createElement() { return elStub(); },
      querySelectorAll() { return []; },
      body: elStub(),
      addEventListener(ev, fn) { listeners[ev] = fn; }
    },
    chrome: {
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener() {} }
      },
      runtime: { getURL: (p) => p },
      notifications: { create() {} }
    },
    navigator: { clipboard: { writeText: async () => {}, readText: async () => '' } },
    location: { reload() {} },
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;' + exportCode, sandbox, { filename: file });
  return sandbox.__api;
}
const t = loadApp('transfer.js', 'globalThis.__api = { normaliseCode, fmtBytes, fmtSpeed, escapeHtml, makeId, previewHtml, safeEntryPath, safeDownloadName };');
const p = loadApp('popup.js', 'globalThis.__api = { makeId };');

// ---------- normaliseCode ----------
check('normaliseCode: full code unchanged', () => assert.strictEqual(t.normaliseCode('leo-abc123'), 'leo-abc123'));
check('normaliseCode: upper case lowered', () => assert.strictEqual(t.normaliseCode('LEO-ABC123'), 'leo-abc123'));
check('normaliseCode: bare 6 chars get prefix', () => assert.strictEqual(t.normaliseCode('abc123'), 'leo-abc123'));
check('normaliseCode: missing hyphen fixed', () => assert.strictEqual(t.normaliseCode('leoabc123'), 'leo-abc123'));
check('normaliseCode: pasted QR payload extracts code', () => assert.strictEqual(t.normaliseCode('leoshare://leo-abc123'), 'leo-abc123'));
check('normaliseCode: QR payload with name param', () => assert.strictEqual(t.normaliseCode('leoshare://leo-xyz789?name=Foo'), 'leo-xyz789'));
check('normaliseCode: surrounding whitespace trimmed', () => assert.strictEqual(t.normaliseCode('  leo-abc123  '), 'leo-abc123'));
check('normaliseCode: spaces inside bare code removed', () => assert.strictEqual(t.normaliseCode('abc 123'), 'leo-abc123'));
check('normaliseCode: empty stays empty', () => {
  assert.strictEqual(t.normaliseCode(''), '');
  assert.strictEqual(t.normaliseCode('   '), '');
  assert.strictEqual(t.normaliseCode(null), '');
});
check('normaliseCode: non-string inputs become empty (no throw)', () => {
  assert.strictEqual(t.normaliseCode(undefined), '');
  assert.strictEqual(t.normaliseCode(123), '');
  assert.strictEqual(t.normaliseCode({}), '');
  assert.strictEqual(t.normaliseCode(['leo-abc123']), '');
});
check('fmtSpeed formats bytes per second', () => {
  assert.strictEqual(t.fmtSpeed(0), '0 B/s');
  assert.strictEqual(t.fmtSpeed(2048), '2.0 KB/s');
});

// ---------- formatting / escaping ----------
check('fmtBytes boundaries', () => {
  assert.strictEqual(t.fmtBytes(0), '0 B');
  assert.strictEqual(t.fmtBytes(1023), '1023 B');
  assert.strictEqual(t.fmtBytes(1024), '1.0 KB');
  assert.strictEqual(t.fmtBytes(1048576), '1.0 MB');
});
check('escapeHtml escapes all five', () => {
  const out = t.escapeHtml(`<a href="x">&'`);
  assert.ok(!out.includes('<a'), out);
  assert.ok(out.includes('&lt;') && out.includes('&amp;') && out.includes('&quot;') && out.includes('&#39;'), out);
});

// ---------- previewHtml (remote-data XSS pin) ----------
check('previewHtml: genuine jpeg data URL renders', () => {
  const html = t.previewHtml({ kind: 'image', data: 'data:image/jpeg;base64,/9j/4AAQ' });
  assert.ok(html.startsWith('<div class="preview"><img src="data:image/jpeg;base64,/9j/4AAQ"'), html);
});
check('previewHtml: attribute-breakout payload renders nothing', () => {
  assert.strictEqual(t.previewHtml({ kind: 'image', data: 'x" onerror="alert(1)' }), '');
});
check('previewHtml: non-image data URL renders nothing', () => {
  assert.strictEqual(t.previewHtml({ kind: 'image', data: 'data:text/html;base64,PHNjcmlwdD4=' }), '');
});
check('previewHtml: text preview is escaped', () => {
  const html = t.previewHtml({ kind: 'text', data: '<script>alert(1)</script>' });
  assert.ok(!html.includes('<script>'), html);
  assert.ok(html.includes('&lt;script&gt;'), html);
});
check('previewHtml: missing preview renders nothing', () => assert.strictEqual(t.previewHtml(null), ''));
check('previewHtml: svg data URL renders nothing (scriptable image)', () => {
  assert.strictEqual(t.previewHtml({ kind: 'image', data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }), '');
});

// ---------- path sanitisation (sender-controlled names) ----------
check('safeEntryPath: traversal and absolute segments stripped, legit paths kept', () => {
  assert.strictEqual(t.safeEntryPath('../../evil.txt'), 'evil.txt');
  assert.strictEqual(t.safeEntryPath('/abs.txt'), 'abs.txt');
  assert.strictEqual(t.safeEntryPath('Photos/../../evil2.txt'), 'Photos/evil2.txt');
  assert.strictEqual(t.safeEntryPath('Photos/IMG_01.jpg'), 'Photos/IMG_01.jpg');
  assert.strictEqual(t.safeEntryPath('C:\\evil.txt'), 'evil.txt');
  assert.strictEqual(t.safeEntryPath('a\\b\\c.txt'), 'a/b/c.txt');
  assert.strictEqual(t.safeEntryPath(''), 'file');
  assert.strictEqual(t.safeEntryPath('..'), 'file');
  assert.strictEqual(t.safeEntryPath(null), 'file');
});
check('safeDownloadName: basename only, no leading dots, legit names kept', () => {
  assert.strictEqual(t.safeDownloadName('../../evil.exe'), 'evil.exe');
  assert.strictEqual(t.safeDownloadName('a/b\\c.txt'), 'c.txt');
  assert.strictEqual(t.safeDownloadName('normal file.pdf'), 'normal file.pdf');
  assert.strictEqual(t.safeDownloadName('.env'), 'env');
  assert.strictEqual(t.safeDownloadName('..'), 'download');
  assert.strictEqual(t.safeDownloadName(''), 'download');
  assert.strictEqual(t.safeDownloadName(null), 'download');
});

// ---------- makeId (format + uniqueness over many samples) ----------
const ID_RE = /^leo-[abcdefghjkmnpqrstuvwxyz23456789]{6}$/;
check('transfer makeId: format and near-uniqueness', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) { const id = t.makeId(); assert.ok(ID_RE.test(id), id); seen.add(id); }
  assert.ok(seen.size >= 190, 'only ' + seen.size + ' distinct of 200');
});
check('popup makeId: format', () => {
  for (let i = 0; i < 50; i++) assert.ok(ID_RE.test(p.makeId()));
});

// ---------- source-level pins for DOM-wiring fixes ----------
const transferSrc = fs.readFileSync(path.join(root, 'transfer.js'), 'utf8');
const popupSrc = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(root, 'transfer.html'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

check('source: right-click pending send picked up while tab open', () => {
  assert.ok(transferSrc.includes('leoSharePendingSend.newValue'), 'storage.onChanged pickup missing');
});
check('source: pending send consumed only after Peer creation in initPeer', () => {
  const peerAt = transferSrc.indexOf('peer = new Peer(myId');
  const consumeAt = transferSrc.indexOf('await consumePendingSend();\n}\n\nfunction attachConn');
  assert.ok(peerAt > 0 && consumeAt > peerAt, 'consumePendingSend not after Peer creation');
});
check('source: folder drop guard accepts items when .files is empty', () => {
  assert.ok(transferSrc.includes('[...e.dataTransfer.items].some((i) => i.kind === \'file\')'), 'drop guard missing');
});
check('source: peer-unavailable clears the stuck connection', () => {
  assert.ok(transferSrc.includes('conns.delete(target)'), 'stuck conn removal missing');
  assert.ok(transferSrc.includes('Could not connect to peer'), 'message-parse attribution missing');
});
check('source: declined/cancelled partials deleted from IndexedDB', () => {
  const calls = transferSrc.split('partialDelete(').length - 1;
  // call sites: onFileEnd (complete) + decline + cancel-download = 3
  assert.ok(calls >= 3, 'only ' + calls + ' partialDelete call sites');
});
check('source: TURN password field is masked', () => {
  assert.ok(/<input type="password" id="turnPass"/.test(htmlSrc), 'turnPass not type=password');
});
check('source: footer version matches manifest', () => {
  assert.ok(htmlSrc.includes('LeoShare v' + manifest.version.split('.').slice(0, 2).join('.')), 'footer version stale');
});
check('source: unused downloads permission removed', () => {
  assert.ok(!manifest.permissions.includes('downloads'), manifest.permissions.join(','));
});
// ---------- second-pass pins ----------
function blockOf(fnSig) {
  const at = transferSrc.indexOf(fnSig);
  assert.ok(at >= 0, fnSig + ' not found');
  const end = transferSrc.indexOf('\n}\n', at);
  return transferSrc.slice(at, end);
}
check('source: remote cancel stops the pump loop; neither handler resets sending', () => {
  const cancel = blockOf('function onFileCancelled(id) {');
  assert.ok(cancel.includes('item.cancelled = true;'), 'onFileCancelled does not flag the item cancelled');
  assert.ok(!cancel.includes('sending = false;'), 'onFileCancelled still resets the pump flag');
  const decline = blockOf('async function onFileDeclined(id) {');
  assert.ok(!decline.includes('sending = false;'), 'onFileDeclined still resets the pump flag');
});
check('source: pump rechecks the connection before sending a chunk', () => {
  assert.ok(/cur\.send\(buf\)/.test(transferSrc), 'post-wait conn recheck missing');
  assert.ok(/endConn\.send\(\{ type: 'file-end'/.test(transferSrc), 'file-end conn recheck missing');
});
check('source: pump never interleaves a second file into a partly-sent peer stream', () => {
  assert.ok(transferSrc.includes('y.sent > 0'), 'per-peer partial-stream guard missing');
});
check('source: clipboard Send again targets the original peer', () => {
  assert.ok(transferSrc.includes('sendClipboardText(item.text, item.peer)'), 'clipboard resend peer missing');
});
check('source: Send-to dropdown choice is wired to selectedContact', () => {
  assert.ok(transferSrc.includes("sendToSelect').addEventListener('change'"), 'sendToSelect change listener missing');
});
check('source: multi-send march starts only when multi was the chosen route', () => {
  assert.ok(transferSrc.includes('multi.length > 1 && !resendTarget'), 'resend exclusivity missing');
});
check('source: failed camera start releases the stream', () => {
  assert.ok(transferSrc.includes('catch (e) { stopScan();'), 'startScan catch cleanup missing');
  assert.ok(transferSrc.includes("scanVideo').srcObject = null"), 'stopScan does not detach the video source');
});
check('source: non-resumable partial records are deleted at load', () => {
  const load = blockOf('async function loadPartials() {');
  assert.ok(load.includes('await partialDelete(p.id)'), 'orphan partial cleanup missing');
  assert.ok(load.includes('p.meta &&'), 'loadPartials does not guard missing meta');
});
check('source: history/clipboard storage saves cannot abort a receive', () => {
  assert.ok(/try \{ await chrome\.storage\.local\.set\(\{ leoShareHistory/.test(transferSrc), 'history save unguarded');
  assert.ok(/try \{ await chrome\.storage\.local\.set\(\{ leoShareClipboard/.test(transferSrc), 'clipboard save unguarded');
});
check('source: peer attribution prefers the authenticated connection peer', () => {
  assert.ok(transferSrc.includes('const from = c ? c.peer : msg.from;'), 'onHello attribution missing');
  assert.ok(transferSrc.includes("const peerCode = c ? c.peer : (msg.from || '');"), 'onClipboard attribution missing');
  assert.ok(transferSrc.includes("const fromCode = c ? c.peer : (msg.from || '');"), 'onMissedNotice attribution missing');
});
check('source: received-file preview guards non-string mime', () => {
  assert.ok(transferSrc.includes("typeof rec.meta.mime === 'string'"), 'mime type guard missing');
});
check('source: channel open also pumps live sends resumed while offline', () => {
  assert.ok(transferSrc.includes('flushOutbox(c.peer);\n    pumpSendQueue();'), 'open-handler pump missing');
});
check('source: advanceMultiSend is reentrancy-guarded', () => {
  assert.ok(transferSrc.includes('if (multiAdvancing) return;'), 'multi-advance guard missing');
});
check('source: popup Open focuses the transfer tab window', () => {
  assert.ok(popupSrc.includes('chrome.windows.update(tabs[0].windowId'), 'popup window focus missing');
});
check('source: password input shares the dark input styling', () => {
  assert.ok(/input\[type=text\], input\[type=password\]/.test(htmlSrc), 'password input not covered by input CSS');
});

// ---------- third-pass pins ----------
check('source: manifest exposes nothing to web pages or other extensions', () => {
  for (const k of ['externally_connectable', 'web_accessible_resources', 'content_scripts', 'host_permissions']) {
    assert.strictEqual(manifest[k], undefined, k + ' present in manifest');
  }
});
check('source: ZIP entries and download names are sanitised at the sinks', () => {
  assert.ok(transferSrc.includes('zip.file(safeEntryPath('), 'ZIP entry not sanitised');
  assert.ok(transferSrc.includes('a.download = safeDownloadName(rec.meta.name)'), 'receive download not sanitised');
  assert.ok(transferSrc.includes("a.download = safeDownloadName(folder) + '.zip'"), 'ZIP download name not sanitised');
});
check('source: element ids in JS all exist in transfer.html', () => {
  const used = new Set([...transferSrc.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  const present = new Set([...htmlSrc.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const missing = [...used].filter((id) => !present.has(id));
  assert.deepStrictEqual(missing, []);
});

// ---------- third-pass behavioural pins (rich DOM stubs) ----------
// A second transfer.js instance whose elements persist per id/selector and
// whose events/timers/clipboard writes are observable, so the inbound-trust
// and chunk-cap fixes run for real instead of by source grep.
function richEl() {
  const el = {
    style: {}, dataset: {}, _handlers: {}, _qs: {},
    textContent: '', innerHTML: '', value: '', checked: false, disabled: false, className: '',
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); } },
    addEventListener(ev, fn) { this._handlers[ev] = fn; },
    querySelector(sel) { if (!this._qs[sel]) this._qs[sel] = richEl(); return this._qs[sel]; },
    querySelectorAll() { return []; },
    appendChild() {}, prepend() {}, remove() {}, click() {}, focus() {}, scrollIntoView() {},
    setAttribute() {}, getAttribute() { return null; }
  };
  return el;
}
function loadAppRich() {
  const byId = {}, store = {}, clipWrites = [], timers = [];
  const sandbox = {
    console, crypto, URL, Uint8Array, Set, Map, Promise, Date, Math, JSON, String, Number, Array, Object, RegExp, ArrayBuffer,
    document: {
      getElementById(id) { if (!byId[id]) byId[id] = richEl(); return byId[id]; },
      createElement() { return richEl(); },
      querySelectorAll() { return []; },
      body: richEl(),
      addEventListener() {}
    },
    chrome: {
      storage: {
        local: {
          async get(k) { if (Array.isArray(k)) { const o = {}; for (const x of k) if (x in store) o[x] = store[x]; return o; } return k in store ? { [k]: store[k] } : {}; },
          async set(o) { Object.assign(store, o); }, async remove(k) { delete store[k]; }
        },
        onChanged: { addListener() {} }
      },
      runtime: { getURL: (p) => 'chrome-extension://testext/' + p, id: 'testextid' },
      notifications: { create() {} }
    },
    navigator: { clipboard: { writeText: async (t) => { clipWrites.push(t); }, readText: async () => '' } },
    location: { reload() {} },
    setTimeout(fn, ms, ...a) { const t = setTimeout(fn, ms, ...a); timers.push(t); return t; },
    clearTimeout, setInterval, clearInterval
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(root, 'transfer.js'), 'utf8');
  vm.runInContext(src + '\n;globalThis.__api = { onHello, onFileMeta, onChunk, onClipboard, getContact, connectTo, incoming, _setPeer: (p) => { peer = p; }, _setMyId: (v) => { myId = v; } };', sandbox, { filename: 'transfer.js' });
  return { api: sandbox.__api, clipWrites, clearTimers() { for (const t of timers) clearTimeout(t); } };
}
function fakeConn(peer) {
  return { peer, open: true, handlers: {}, sent: [],
    on(ev, fn) { this.handlers[ev] = fn; }, send(m) { this.sent.push(m); }, close() {} };
}
async function richChecks() {
  const rich = loadAppRich();
  const R = rich.api;
  R._setMyId('leo-me0001');
  try {
    const atk = fakeConn('leo-atk001');
    await checkAsync('pass3 behaviour: inbound hello does not create a contact', async () => {
      await R.onHello({ type: 'hello', from: 'leo-atk001', displayName: 'Stranger' }, atk);
      assert.ok(!R.getContact('leo-atk001'), 'inbound peer became a contact on hello');
    });
    await checkAsync('pass3 behaviour: first file from inbound peer prompts; Accept tap accepts and adds the contact', async () => {
      R.onFileMeta({ id: 'f-atk1', name: 'evil.exe', size: 100, mime: 'application/octet-stream', path: 'evil.exe', folder: '' }, atk);
      const rec = R.incoming.get('f-atk1');
      assert.strictEqual(rec.accepted, false, 'first inbound file auto-accepted');
      const click = rec.el._qs['.accept']._handlers.click;
      assert.strictEqual(typeof click, 'function');
      click();
      assert.strictEqual(rec.accepted, true, 'Accept tap did not accept');
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      assert.ok(R.getContact('leo-atk001'), 'Accept tap did not add the contact');
    });
    await checkAsync('pass3 behaviour: outbound connect still adds the contact on open', async () => {
      const peerObj = { disconnected: false, last: null, connect(code) { this.last = fakeConn(code); return this.last; } };
      R._setPeer(peerObj);
      R.connectTo('leo-out001');
      await peerObj.last.handlers.open();
      assert.ok(R.getContact('leo-out001'), 'outbound peer not added as contact');
    });
    await checkAsync('pass3 behaviour: clipboard from a non-contact does not overwrite the OS clipboard; from a contact does', async () => {
      await R.onClipboard({ text: 'stranger-text', from: 'leo-clip001', displayName: 'S' }, fakeConn('leo-clip001'));
      assert.ok(!rich.clipWrites.includes('stranger-text'), 'non-contact clipboard overwrote local clipboard');
      await R.onClipboard({ text: 'friend-text', from: 'leo-out001', displayName: 'F' }, fakeConn('leo-out001'));
      assert.ok(rich.clipWrites.includes('friend-text'), 'contact clipboard was not copied');
    });
    await checkAsync('pass3 behaviour: chunks are capped at the declared size', async () => {
      const rec = { meta: { id: 'f-cap1', size: 100, name: 'x.bin' }, chunks: [], received: 0, accepted: true, done: false, fromPeer: 'leo-cap001', bar: { style: {} }, pctEl: { textContent: '' }, lastSaved: 0 };
      R.incoming.set('f-cap1', rec);
      const c = fakeConn('leo-cap001');
      R.onChunk(new Uint8Array(150), c);
      assert.strictEqual(rec.received, 100);
      R.onChunk(new Uint8Array(150), c);
      assert.strictEqual(rec.received, 100);
      assert.strictEqual(rec.chunks.length, 1);
      assert.strictEqual(rec.chunks[0].byteLength, 100);
    });
  } finally {
    rich.clearTimers();
  }
}

richChecks().then(() => {
  console.log('---');
  console.log(passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) { console.log(failures.join('\n')); process.exit(1); }
});
