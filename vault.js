/* Cloud Vault — private per-user file storage on Supabase Storage.
 * Features: upload queue (parallel, progress, cancel, retry), drag & drop, paste, camera, folders,
 * favourites, recent, trash with restore + 30-day purge, multi-select bulk actions, grid/list,
 * search/sort, full-screen viewer (image/pdf/video/audio/text) with swipe, share links with expiry,
 * storage breakdown, offline list cache, SmartScan bridge. Exposes window.Vault. */
(function () {
  'use strict';
  const { $, esc, ic, toast, sheet, closeSheet, confirmBox, promptBox, sha256Hex, fmtSize, fmtDate, fmtDateTime } = UI;
  const C = window.VAULT_CFG, SB = C.supabase;
  const BUCKET = C.vault.bucket, TABLE = C.vault.table, QUOTA = 1024 ** 4, MAX_FILE = C.vault.maxFileBytes;
  const DEFAULT_FOLDERS = ['Uploads', 'Scans', 'Receipts', 'Documents'];
  const SORTS = { new: 'Newest', old: 'Oldest', name: 'Name', size: 'Size' };
  const TRASH_DAYS = 30, CONCURRENCY = 2, SIGN_TTL = 3600;
  const TTLS = [['1 hour', 3600], ['1 day', 86400], ['7 days', 604800], ['30 days', 2592000]];

  const st = {
    email: '', uk: '', items: [], loaded: false, loading: false, error: '', offline: false, lastLoad: 0,
    view: 'files', folder: 'All', q: '', sort: 'new', layout: 'list',
    sel: new Set(), selMode: false, uploads: [], urlCache: new Map(), customFolders: []
  };
  let root = null, running = 0, suppressClick = false;
  const reserved = new Set();
  // SmartScan -> cloud list sync state
  let syncMap = {}, syncUk = '', syncing = false, syncAgain = false, pendCount = 0;
  const thumbCache = new Map();

  // ---------- http ----------
  const base = () => String(SB.url || '').replace(/\/+$/, '');
  const hdr = (extra) => Object.assign({ apikey: SB.anonKey, Authorization: 'Bearer ' + SB.anonKey }, extra || {});
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
  function friendlyError(status, body) {
    let msg = ''; try { const j = JSON.parse(body); msg = j.message || j.error || j.hint || ''; } catch (_) { msg = String(body || '').slice(0, 160); }
    if (/starred|trashed_at|PGRST204/i.test(msg)) return 'Vault needs a database update. Run SUPABASE_SETUP.sql again in Supabase.';
    if (status === 404 || /bucket not found|relation .* does not exist|PGRST205|Could not find the table/i.test(msg + ' ')) return 'Cloud storage is not set up yet. Run SUPABASE_SETUP.sql in your Supabase SQL editor.';
    if (status === 413 || /exceeded the maximum allowed size/i.test(msg)) return 'File is larger than ' + fmtSize(MAX_FILE) + '.';
    if (status === 401 || status === 403) return 'Supabase refused the request (' + status + (msg ? ': ' + String(msg).slice(0, 120) : '') + '). Run the full SUPABASE_SETUP.sql (it includes the GRANT lines) in this project and check the key and URL in config.js.';
    return msg || ('Request failed (' + status + ')');
  }
  async function rest(path, opts) {
    const r = await fetch(base() + '/rest/v1/' + path, Object.assign({}, opts, { headers: hdr(Object.assign({ 'Content-Type': 'application/json' }, (opts && opts.headers) || {})) }));
    if (!r.ok) throw new Error(friendlyError(r.status, await r.text().catch(() => '')));
    return r;
  }
  const isNet = (e) => /Failed to fetch|NetworkError|Load failed|Network error/i.test((e && e.message) || '');

  // ---------- prefs / cache ----------
  const prefKey = 'vault_prefs_v1';
  function loadPrefs() { try { const p = JSON.parse(localStorage.getItem(prefKey)) || {}; if (p.layout) st.layout = p.layout; if (p.sort) st.sort = p.sort; } catch (_) {} }
  function savePrefs() { try { localStorage.setItem(prefKey, JSON.stringify({ layout: st.layout, sort: st.sort })); } catch (_) {} }
  const cacheKey = () => 'vault_cache_' + st.uk;
  const folderKey = () => 'vault_folders_' + st.uk;
  function cacheSave() { try { localStorage.setItem(cacheKey(), JSON.stringify({ t: Date.now(), items: st.items.slice(0, 3000) })); } catch (_) {} }
  function cacheLoad() { try { const c = JSON.parse(localStorage.getItem(cacheKey())); if (c && Array.isArray(c.items)) return c.items; } catch (_) {} return null; }
  function loadFolders() { try { st.customFolders = JSON.parse(localStorage.getItem(folderKey())) || []; } catch (_) { st.customFolders = []; } }
  function saveFolders() { try { localStorage.setItem(folderKey(), JSON.stringify(st.customFolders)); } catch (_) {} }

  // ---------- user ----------
  async function ensureUser() {
    const email = (window.Auth ? Auth.email() : '').trim().toLowerCase();
    if (!email) throw new Error('Sign in first');
    if (email !== st.email) {
      st.email = email; st.uk = (await sha256Hex('galmee-files:' + email)).slice(0, 40);
      st.items = []; st.loaded = false; st.view = 'files'; st.folder = 'All'; st.q = ''; st.sel.clear(); st.selMode = false; st.urlCache.clear(); st.uploads = [];
      loadFolders(); loadSync(); thumbCache.clear();
      const c = cacheLoad(); if (c) { st.items = c; st.loaded = true; st.offline = true; }
    }
    return st.uk;
  }

  // ---------- helpers ----------
  const byId = (id) => st.items.find((i) => i.id === id);
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : 'f' + Date.now() + Math.random().toString(16).slice(2));
  const safeName = (n) => String(n || 'file').normalize('NFKD').replace(/[^\w.\-]+/g, '_').replace(/_+/g, '_').slice(-80) || 'file';
  const kind = (it) => { const m = (it.mime_type || '').toLowerCase(), n = (it.name || '').toLowerCase(); if (m.startsWith('image/')) return 'image'; if (m === 'application/pdf' || n.endsWith('.pdf')) return 'pdf'; if (m.startsWith('video/')) return 'video'; if (m.startsWith('audio/')) return 'audio'; if (m.startsWith('text/') || /\.(txt|md|json|csv|log|xml|ya?ml|ini|js|css|html?)$/.test(n)) return 'text'; if (/\.(docx?|rtf|odt)$/.test(n)) return 'doc'; if (/\.(xlsx?|ods)$/.test(n)) return 'sheet'; if (/\.(zip|rar|7z|tar|gz)$/.test(n)) return 'zip'; return 'file'; };
  const KC = { image: '#0ea5e9', pdf: '#dc2626', video: '#7c3aed', audio: '#db2777', text: '#0d9488', doc: '#2563eb', sheet: '#16a34a', zip: '#d97706', file: '#64748b' };
  const KL = { image: 'IMG', pdf: 'PDF', video: 'VID', audio: 'AUD', text: 'TXT', doc: 'DOC', sheet: 'XLS', zip: 'ZIP', file: 'FILE' };
  const KN = { image: 'Images', pdf: 'PDFs', video: 'Video', audio: 'Audio', text: 'Text', doc: 'Documents', sheet: 'Sheets', zip: 'Archives', file: 'Other' };
  const live = () => st.items.filter((i) => !i.trashed_at);
  const trashed = () => st.items.filter((i) => i.trashed_at);

  function folderList() {
    const set = new Set(DEFAULT_FOLDERS); st.customFolders.forEach((f) => set.add(f)); live().forEach((i) => i.folder && set.add(i.folder));
    const rest2 = Array.from(set).filter((f) => !DEFAULT_FOLDERS.includes(f)).sort((a, b) => a.localeCompare(b));
    return DEFAULT_FOLDERS.concat(rest2);
  }
  function uniqueName(name, folder) {
    const taken = new Set(st.items.filter((i) => i.folder === folder && !i.trashed_at).map((i) => i.name.toLowerCase()));
    reserved.forEach((k) => { if (k.startsWith(folder + '\u0000')) taken.add(k.slice(folder.length + 1)); });
    if (!taken.has(name.toLowerCase())) return name;
    const dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
    for (let n = 2; n < 1000; n++) { const c = stem + ' (' + n + ')' + ext; if (!taken.has(c.toLowerCase())) return c; }
    return stem + '-' + Date.now() + ext;
  }

  // ---------- data layer ----------
  async function loadList(silent) {
    try { await ensureUser(); } catch (_) { return; }
    st.loading = true; if (!silent) st.error = ''; renderAll();
    try {
      const r = await rest(TABLE + '?user_key=eq.' + encodeURIComponent(st.uk) + '&select=*&order=created_at.desc&limit=5000');
      st.items = await r.json(); st.loaded = true; st.offline = false; st.error = ''; st.lastLoad = Date.now(); cacheSave();
      purgeOldTrash(); setTimeout(() => syncScans(), 0); setTimeout(() => prewarmScanner(), 800);
    } catch (e) {
      st.offline = isNet(e);
      if (!st.items.length) st.error = st.offline ? 'You appear to be offline. Files will load when you reconnect.' : ((e && e.message) || 'Could not load files');
      else if (!st.offline) toast(e.message);
    } finally { st.loading = false; renderAll(); }
  }

  function purgeOldTrash() {
    const cut = Date.now() - TRASH_DAYS * 864e5;
    const old = trashed().filter((i) => new Date(i.trashed_at).getTime() < cut);
    if (old.length) deleteForever(old).catch(() => {});
  }

  function xhrUpload(path, file, onProgress, setAbort) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', base() + '/storage/v1/object/' + BUCKET + '/' + encPath(path));
      const h = hdr({ 'x-upsert': 'false', 'cache-control': 'max-age=3600', 'Content-Type': file.type || 'application/octet-stream' });
      Object.keys(h).forEach((k) => x.setRequestHeader(k, h[k]));
      x.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
      x.onload = () => (x.status >= 200 && x.status < 300 ? resolve() : reject(new Error(friendlyError(x.status, x.responseText))));
      x.onerror = () => reject(new Error('Network error'));
      x.onabort = () => reject(new Error('Cancelled'));
      x.ontimeout = () => reject(new Error('Upload timed out'));
      x.timeout = 10 * 60 * 1000;
      if (setAbort) setAbort(() => x.abort());
      x.send(file);
    });
  }

  async function uploadOne(u) {
    const file = u.file, meta = u.meta || {};
    if (file.size > MAX_FILE) throw new Error('Larger than ' + fmtSize(MAX_FILE));
    if (file.size === 0) throw new Error('File is empty');
    const id = newId(), folder = meta.folder || 'Uploads';
    const name = uniqueName(file.name || 'file', folder);
    const rkey = folder + '\u0000' + name.toLowerCase(); reserved.add(rkey);
    const path = u.uk + '/' + new Date().getFullYear() + '/' + id + '_' + safeName(name);
    try {
      let lastErr = null;
      for (let a = 0; a < 3; a++) {
        try { await xhrUpload(path, file, (p) => { u.p = p; throttledUploads(); }, (fn) => { u.abort = fn; }); lastErr = null; break; }
        catch (e) { lastErr = e; if (u.cancelled || !/Network error|timed out/i.test(e.message)) break; await new Promise((r) => setTimeout(r, 800 * (a + 1))); }
      }
      if (lastErr) throw lastErr;
      const row = { id, user_key: u.uk, name, folder, source: meta.source || 'upload', mime_type: file.type || 'application/octet-stream', size_bytes: file.size, storage_path: path, pages: meta.pages || null };
      try { await rest(TABLE, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(row) }); }
      catch (e) { fetch(base() + '/storage/v1/object/' + BUCKET, { method: 'DELETE', headers: hdr({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: [path] }) }).catch(() => {}); throw e; }
      row.created_at = new Date().toISOString(); row.starred = false; row.trashed_at = null;
      if (u.uk === st.uk) { st.items.unshift(row); cacheSave(); if (meta.docId) { syncMap[meta.docId] = { cid: id }; saveSync(); refreshPending(); } }
      return row;
    } finally { reserved.delete(rkey); }
  }

  async function signedUrl(item, opts) {
    const o = opts || {}, ttl = o.ttl || SIGN_TTL;
    const key = item.id + '|' + (o.download ? 'd' : '') + '|' + ttl;
    const hit = st.urlCache.get(key); if (hit && hit.exp > Date.now() + 60000) return hit.url;
    const r = await fetch(base() + '/storage/v1/object/sign/' + BUCKET + '/' + encPath(item.storage_path), { method: 'POST', headers: hdr({ 'Content-Type': 'application/json' }), body: JSON.stringify({ expiresIn: ttl }) });
    if (!r.ok) throw new Error(friendlyError(r.status, await r.text().catch(() => '')));
    const j = await r.json();
    let url = base() + '/storage/v1' + j.signedURL;
    if (o.download) url += (url.includes('?') ? '&' : '?') + 'download=' + encodeURIComponent(item.name);
    st.urlCache.set(key, { url, exp: Date.now() + ttl * 1000 });
    return url;
  }

  const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
  const inList = (items) => 'id=in.(' + items.map((i) => encodeURIComponent(i.id)).join(',') + ')';

  async function patch(items, p) {
    items = [].concat(items); if (!items.length) return;
    for (const part of chunk(items, 40)) await rest(TABLE + '?user_key=eq.' + encodeURIComponent(st.uk) + '&' + inList(part), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(p) });
    items.forEach((i) => Object.assign(i, p)); cacheSave();
  }
  async function deleteForever(items) {
    items = [].concat(items); if (!items.length) return;
    for (const part of chunk(items, 80)) {
      const r = await fetch(base() + '/storage/v1/object/' + BUCKET, { method: 'DELETE', headers: hdr({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: part.map((i) => i.storage_path) }) });
      if (!r.ok) throw new Error(friendlyError(r.status, await r.text().catch(() => '')));
      await rest(TABLE + '?user_key=eq.' + encodeURIComponent(st.uk) + '&' + inList(part), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    }
    const gone = new Set(items.map((i) => i.id)); st.items = st.items.filter((i) => !gone.has(i.id)); st.sel.forEach((id) => { if (gone.has(id)) st.sel.delete(id); }); cacheSave();
  }

  // ---------- upload queue ----------
  let upT = 0;
  function throttledUploads() { if (upT) return; upT = setTimeout(() => { upT = 0; renderUploads(); }, 150); }
  function enqueue(entries) {
    return new Promise((resolve) => {
      ensureUser().then((uk) => {
        const batch = { remaining: entries.length, ok: 0, failed: 0, resolve };
        entries.forEach((en) => st.uploads.push({ id: newId(), uk, file: en.file, meta: en.meta, name: en.file.name || 'file', size: en.file.size, p: 0, state: 'queue', err: '', batch }));
        renderUploads(); pump();
      }).catch((e) => { toast(e.message); resolve({ ok: 0, failed: entries.length, error: e.message }); });
    });
  }
  function finishBatch(u, ok) { const b = u.batch; if (!b) return; if (ok) b.ok++; else b.failed++; if (--b.remaining === 0) b.resolve({ ok: b.ok, failed: b.failed }); u.batch = null; }
  function pump() {
    while (running < CONCURRENCY) {
      const u = st.uploads.find((x) => x.state === 'queue'); if (!u) break;
      u.state = 'up'; running++; renderUploads();
      uploadOne(u).then(() => { u.state = 'done'; u.p = 1; finishBatch(u, true); setTimeout(() => dismissUpload(u.id), 2200); })
        .catch((e) => { u.state = 'err'; u.err = e.message || 'Failed'; finishBatch(u, false); if (u.cancelled) dismissUpload(u.id); })
        .finally(() => { running--; renderAll(); pump(); });
    }
  }
  function dismissUpload(id) { st.uploads = st.uploads.filter((x) => x.id !== id); renderUploads(); }
  async function uploadFiles(files, meta) {
    files = Array.from(files || []); if (!files.length) return { ok: 0, failed: 0 };
    const res = await enqueue(files.map((f) => ({ file: f, meta: Object.assign({}, meta) })));
    if (res.ok) toast(res.ok + ' file' + (res.ok === 1 ? '' : 's') + ' saved to cloud');
    return res;
  }
  const curFolder = () => (st.view === 'files' && st.folder !== 'All' ? st.folder : 'Uploads');

  // ---------- styles ----------
  // (all vault styles live in app.css)

  // ---------- rendering ----------
  function visible() {
    let l = st.items.filter((i) => (st.view === 'trash' ? !!i.trashed_at : !i.trashed_at));
    if (st.view === 'starred') l = l.filter((i) => i.starred);
    if (st.view === 'recent') { const cut = Date.now() - 30 * 864e5; l = l.filter((i) => new Date(i.created_at).getTime() >= cut); }
    if (st.view === 'files' && st.folder !== 'All') l = l.filter((i) => i.folder === st.folder);
    const q = st.q.trim().toLowerCase(); if (q) l = l.filter((i) => i.name.toLowerCase().includes(q));
    const s = st.view === 'recent' ? 'new' : st.sort;
    if (s === 'name') l.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    else if (s === 'size') l.sort((a, b) => b.size_bytes - a.size_bytes);
    else if (s === 'old') l.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    else l.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return l;
  }

  function shell() {
    root.innerHTML = `
      <div class="vt-top">
        <label class="vt-search">${ic('search', 18)}<input id="vtQ" name="vault_file_search" type="search" placeholder="Search files" autocomplete="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore value="${esc(st.q)}"></label>
        <button class="vt-icon" data-act="layout" id="vtLayoutBtn" aria-label="Toggle layout"></button>
        <button class="vt-icon" data-act="select" id="vtSelBtn" aria-label="Select files">${ic('check', 18)}</button>
      </div>
      <div id="vtUsage"></div>
      <div id="vtBanner"></div>
      <div class="vt-chips" id="vtChips"></div>
      <div id="vtUploads"></div>
      <div class="vt-sortrow" id="vtSortRow"></div>
      <div id="vtList"></div>
      <button class="vt-fab" data-act="fab" id="vtFab" aria-label="Add">${ic('plus', 26)}</button>
      <nav class="bottom-nav" id="vtTabs"></nav>
      <div class="vt-selbar" id="vtSelBar"></div>
      <input type="file" id="vtFile" multiple hidden>
      <input type="file" id="vtCam" accept="image/*" capture="environment" hidden>`;
    const q = $('vtQ');
    q.addEventListener('input', () => { st.q = q.value; renderList(); renderSortRow(); });
    $('vtFile').addEventListener('change', (e) => { const f = Array.from(e.target.files || []); e.target.value = ''; if (f.length) uploadFiles(f, { source: 'upload', folder: curFolder() }); });
    $('vtCam').addEventListener('change', (e) => {
      const f = Array.from(e.target.files || []); e.target.value = ''; if (!f.length) return;
      const d = new Date(), p = (n) => String(n).padStart(2, '0');
      const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
      uploadFiles(f.map((x, i) => new File([x], 'photo-' + stamp + (f.length > 1 ? '-' + (i + 1) : '') + '.' + ((x.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg')), { type: x.type })), { source: 'upload', folder: curFolder() });
    });
  }

  function renderAll() { if (!root) return; if (!$('vtList')) shell(); renderTabs(); renderUsage(); renderBanner(); renderChips(); renderUploads(); renderSortRow(); renderList(); renderSelBar(); const lb = $('vtLayoutBtn'); if (lb) lb.innerHTML = ic(st.layout === 'grid' ? 'list' : 'grid', 18); const sb = $('vtSelBtn'); if (sb) sb.classList.toggle('on', st.selMode); }

  function renderTabs() {
    const tabs = [['files', 'Files', 'folder', 0], ['recent', 'Recent', 'clock', 0], ['starred', 'Starred', 'star', live().filter((i) => i.starred).length], ['trash', 'Trash', 'trash', trashed().length], ['scanset', 'Settings', 'settings', 0]];
    $('vtTabs').innerHTML = tabs.map(([k, l, i, n]) => `<button class="nav-btn ${st.view === k ? 'active' : ''}" ${k === 'scanset' ? 'data-act="scanset"' : 'data-view="' + k + '"'} aria-label="${l}">${ic(i, 24)}<span>${l}</span>${n ? '<i>' + (n > 99 ? '99+' : n) + '</i>' : ''}</button>`).join('');
  }

  function renderUsage() {
    const el = $('vtUsage'); if (!el) return;
    const all = st.items, used = all.reduce((s, i) => s + (Number(i.size_bytes) || 0), 0), pct = Math.min(100, (used / QUOTA) * 100);
    const by = {}; live().forEach((i) => { const k = kind(i); by[k] = (by[k] || 0) + (Number(i.size_bytes) || 0); });
    const tb = trashed().reduce((s, i) => s + (Number(i.size_bytes) || 0), 0); if (tb) by.trash = tb;
    const keys = Object.keys(by).sort((a, b) => by[b] - by[a]);
    const seg = keys.map((k) => `<i style="width:${Math.max(0.5, (by[k] / QUOTA) * 100).toFixed(2)}%;background:${k === 'trash' ? '#94a3b8' : KC[k]}"></i>`).join('');
    const leg = keys.slice(0, 5).map((k) => `<span><b style="background:${k === 'trash' ? '#94a3b8' : KC[k]}"></b>${k === 'trash' ? 'Trash' : KN[k]} ${fmtSize(by[k])}</span>`).join('');
    el.innerHTML = `<div class="vt-usage"><div class="vt-usage-t"><span>${ic('cloud', 16)} <b>${fmtSize(used)}</b> of ${fmtSize(QUOTA)}</span><span>${live().length} file${live().length === 1 ? '' : 's'}</span></div><div class="vt-meter ${pct > 90 ? 'hot' : ''}">${seg}</div>${leg ? '<div class="vt-legend">' + leg + '</div>' : ''}</div>`;
  }

  function renderBanner() {
    const el = $('vtBanner'); if (!el) return;
    let h = st.offline && st.items.length ? `<div class="vt-note warn">Offline — showing your last saved list. <button data-act="refresh">Retry</button></div>` : '';
    if (pendCount > 0 && !autoScanOn()) h += `<div class="vt-note">${pendCount} SmartScan document${pendCount === 1 ? ' is' : 's are'} not in your cloud list yet. <button data-act="syncscans">Upload now</button></div>`;
    el.innerHTML = h;
  }

  function renderChips() {
    const el = $('vtChips'); if (!el) return;
    if (st.view !== 'files') { el.style.display = 'none'; return; }
    el.style.display = '';
    const cnt = {}; live().forEach((i) => { cnt[i.folder] = (cnt[i.folder] || 0) + 1; });
    el.innerHTML = ['All'].concat(folderList()).map((f) => `<button class="vt-chip ${st.folder === f ? 'on' : ''}" data-folder="${esc(f)}">${f === 'All' ? '' : ic('folder', 14)}${esc(f)} <i>${f === 'All' ? live().length : (cnt[f] || 0)}</i></button>`).join('') + `<button class="vt-chip dash" data-act="newfolder">${ic('plus', 14)}Folder</button>`;
  }

  function renderUploads() {
    const el = $('vtUploads'); if (!el) return;
    el.innerHTML = st.uploads.map((u) => {
      const status = u.state === 'err' ? esc(u.err) : u.state === 'done' ? 'Uploaded' : u.state === 'queue' ? 'Waiting…' : Math.round(u.p * 100) + '%';
      const btn = u.state === 'err' ? `<button data-act="retry" data-uid="${u.id}">Retry</button><button data-act="dismiss" data-uid="${u.id}">${ic('x', 14)}</button>` : u.state === 'done' ? '' : `<button data-act="cancelup" data-uid="${u.id}">${ic('x', 14)}</button>`;
      return `<div class="vt-up ${u.state === 'err' ? 'fail' : ''} ${u.state === 'done' ? 'ok' : ''}"><div class="vt-up-r"><span class="vt-up-n">${esc(u.name)}</span><span class="vt-up-s">${status}</span>${btn}</div>${u.state === 'up' || u.state === 'queue' ? `<div class="vt-meter thin"><i style="width:${Math.round(u.p * 100)}%;background:var(--accent)"></i></div>` : ''}</div>`;
    }).join('');
  }

  function renderSortRow() {
    const el = $('vtSortRow'); if (!el) return;
    const n = visible().length;
    let left = n + ' item' + (n === 1 ? '' : 's');
    if (st.view === 'trash') left += ` · auto-deleted after ${TRASH_DAYS} days`;
    let right = '';
    if (st.view === 'trash') right = trashed().length ? `<button class="vt-link danger" data-act="emptytrash">Empty trash</button>` : '';
    else {
      right = `<button id="vtSort" class="vt-sortbtn" aria-label="Sort">${SORTS[st.sort] || SORTS.new} ▾</button>`;
      if (st.view === 'files' && st.folder !== 'All' && !DEFAULT_FOLDERS.includes(st.folder)) right = `<button class="vt-link" data-act="folderopts">Folder options</button>` + right;
    }
    el.innerHTML = `<span>${left}</span><span class="vt-sr-r">${right}</span>`;
    const s = $('vtSort'); if (s) s.addEventListener('click', () => {
      const sh = sheet('<h3>Sort by</h3>' + Object.keys(SORTS).map((k) => `<button class="ui-act" data-s="${k}">${SORTS[k]}${st.sort === k ? ' ✓' : ''}</button>`).join(''));
      sh.querySelectorAll('[data-s]').forEach((x) => x.addEventListener('click', () => { st.sort = x.dataset.s; savePrefs(); closeSheet(); renderSortRow(); renderList(); }));
    });
  }

  function itemHtml(it) {
    const k = kind(it), sel = st.sel.has(it.id);
    const thumb = `<div class="vt-thumb" data-thumb="${k === 'image' && it.size_bytes < 6e6 ? esc(it.id) : ''}" data-scanthumb="${k === 'pdf' && it.source === 'scan' ? esc(it.id) : ''}" style="background-color:${KC[k]}">${KL[k]}</div>`;
    const sub = st.layout === 'grid' ? fmtSize(it.size_bytes) : `${fmtSize(it.size_bytes)} · ${fmtDate(it.created_at)} · ${esc(it.folder)}${it.pages ? ' · ' + it.pages + ' pg' : ''}`;
    return `<div class="vt-item ${sel ? 'sel' : ''}" data-id="${esc(it.id)}">${st.selMode ? `<span class="vt-chk ${sel ? 'on' : ''}">${sel ? ic('check', 14) : ''}</span>` : ''}${thumb}<div class="vt-info"><div class="vt-name">${esc(it.name)}${it.starred ? `<span class="vt-star">${ic('star', 12)}</span>` : ''}</div><div class="vt-sub">${sub}</div></div>${st.selMode ? '' : `<button class="vt-more" data-menu="${esc(it.id)}" aria-label="More">${ic('more', 20)}</button>`}</div>`;
  }

  function renderList() {
    const el = $('vtList'); if (!el) return;
    el.className = 'vt-list ' + st.layout;
    const list = visible();
    if (st.error && !st.items.length) { el.innerHTML = `<div class="vt-empty err">${esc(st.error)}<br><br><button class="ui-btn alt" data-act="refresh" style="max-width:160px;margin:0 auto">Try again</button></div>`; return; }
    if (st.loading && !st.loaded) { el.innerHTML = '<div class="vt-skel"></div><div class="vt-skel"></div><div class="vt-skel"></div>'; return; }
    if (!list.length) {
      const msg = st.q ? 'No files match your search.' : st.view === 'trash' ? 'Trash is empty.' : st.view === 'starred' ? 'No starred files yet.<br>Star a file to find it here quickly.' : st.view === 'recent' ? 'Nothing uploaded in the last 30 days.' : st.folder !== 'All' ? 'This folder is empty.' : 'Your vault is empty.<br>Upload a file or scan a document to store it safely in the cloud.';
      el.innerHTML = `<div class="vt-empty">${ic(st.view === 'trash' ? 'trash' : 'cloud', 40)}<p>${msg}</p>${st.view === 'files' && !st.q ? `<button class="ui-btn" data-act="pick" style="max-width:200px;margin:12px auto 0">${ic('upload', 18)} Upload files</button>` : ''}</div>`; return;
    }
    el.innerHTML = list.map(itemHtml).join('');
    lazyThumbs(el);
  }

  function lazyThumbs(el) {
    localThumbs(el.querySelectorAll('[data-scanthumb]:not([data-scanthumb=""])'));
    const els = el.querySelectorAll('[data-thumb]:not([data-thumb=""])'); if (!els.length) return;
    const load = async (t) => { const it = byId(t.dataset.thumb); if (!it) return; try { const u = await signedUrl(it); t.style.backgroundImage = 'url("' + u + '")'; t.textContent = ''; t.classList.add('img'); } catch (_) {} };
    if (!('IntersectionObserver' in window)) { els.forEach(load); return; }
    const io = new IntersectionObserver((ents) => ents.forEach((e) => { if (e.isIntersecting) { io.unobserve(e.target); load(e.target); } }), { rootMargin: '160px' });
    els.forEach((t) => io.observe(t));
  }

  function renderSelBar() {
    const el = $('vtSelBar'), fab = $('vtFab'); if (!el) return;
    const on = st.selMode; el.classList.toggle('open', on); if (fab) fab.style.display = on ? 'none' : ''; const nv = $('vtTabs'); if (nv) nv.style.display = on ? 'none' : '';
    if (!on) { el.innerHTML = ''; return; }
    const n = st.sel.size, tr = st.view === 'trash';
    const b = (a, i, l, c) => `<button class="${c || ''}" data-act="${a}" ${n ? '' : 'disabled'}>${ic(i, 20)}<span>${l}</span></button>`;
    el.innerHTML = `<div class="vt-sel-top"><button data-act="selexit">${ic('x', 18)}</button><b>${n} selected</b><button class="vt-link" data-act="selall">Select all</button></div><div class="vt-sel-acts">${tr ? b('b_restore', 'restore', 'Restore') + b('b_delete', 'trash', 'Delete', 'danger') : b('b_star', 'star', 'Star') + b('b_move', 'folder', 'Move') + b('b_download', 'download', 'Download') + b('b_trash', 'trash', 'Trash', 'danger')}</div>`;
  }

  // ---------- selection ----------
  function enterSel(id) { st.selMode = true; if (id) st.sel.add(id); renderAll(); }
  function exitSel() { st.selMode = false; st.sel.clear(); renderAll(); }
  function toggleSel(id) { if (st.sel.has(id)) st.sel.delete(id); else st.sel.add(id); renderList(); renderSelBar(); }
  const selItems = () => Array.from(st.sel).map(byId).filter(Boolean);

  // ---------- actions ----------
  async function run(fn, okMsg) { try { await fn(); if (okMsg) toast(okMsg); } catch (e) { toast(e.message || 'Something went wrong'); } renderAll(); }

  async function trashItems(items) {
    const n = items.length; if (!n) return;
    await run(() => patch(items, { trashed_at: new Date().toISOString() }), n === 1 ? 'Moved to trash' : n + ' files moved to trash');
    if (st.selMode) exitSel();
  }
  async function restoreItems(items) { await run(() => patch(items, { trashed_at: null }), 'Restored'); if (st.selMode) exitSel(); }
  async function foreverItems(items) {
    const ok = await confirmBox('Delete permanently?', (items.length === 1 ? '“' + items[0].name + '”' : items.length + ' files') + ' will be removed from the cloud and cannot be recovered.', 'Delete forever', true);
    if (!ok) return; await run(() => deleteForever(items), 'Deleted'); if (st.selMode) exitSel();
  }
  async function starItems(items) { const v = !items.every((i) => i.starred); await run(() => patch(items, { starred: v }), v ? 'Starred' : 'Removed star'); }

  async function downloadItems(items) {
    for (let i = 0; i < items.length; i++) {
      try { const u = await signedUrl(items[i], { download: true }); const a = document.createElement('a'); a.href = u; a.download = items[i].name; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove(); }
      catch (e) { toast(e.message); }
      if (i < items.length - 1) await new Promise((r) => setTimeout(r, 450));
    }
    toast(items.length === 1 ? 'Downloading ' + items[0].name : 'Downloading ' + items.length + ' files');
  }

  function shareItem(it) {
    const sh = sheet(`<h3>Share “${esc(it.name)}”</h3><p class="ui-p">Anyone with the link can open this file until it expires.</p><div class="vt-ttl">${TTLS.map(([l, s], i) => `<button class="vt-chip ${i === 2 ? 'on' : ''}" data-ttl="${s}">${l}</button>`).join('')}</div><input class="ui-input" id="vtShareUrl" readonly placeholder="Creating link…"><div class="ui-row"><button class="ui-btn alt" data-x="close">Close</button><button class="ui-btn" data-x="copy">${ic('copy', 16)} Copy link</button><button class="ui-btn alt" data-x="send">${ic('share', 16)}</button></div>`);
    let ttl = 604800, url = '';
    const gen = async () => { const inp = sh.querySelector('#vtShareUrl'); inp.value = ''; inp.placeholder = 'Creating link…'; try { url = await signedUrl(it, { ttl }); inp.value = url; } catch (e) { inp.placeholder = e.message; url = ''; } };
    sh.querySelectorAll('[data-ttl]').forEach((b) => b.addEventListener('click', () => { ttl = Number(b.dataset.ttl); sh.querySelectorAll('[data-ttl]').forEach((x) => x.classList.toggle('on', x === b)); gen(); }));
    sh.querySelector('[data-x="close"]').onclick = closeSheet;
    sh.querySelector('[data-x="copy"]').onclick = async () => { if (!url) return; try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch (_) { sh.querySelector('#vtShareUrl').select(); toast('Press Copy on your keyboard'); } };
    sh.querySelector('[data-x="send"]').onclick = async () => { if (!url) return; if (navigator.share) { try { await navigator.share({ title: it.name, url }); } catch (_) {} } else { try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch (_) {} } };
    gen();
  }

  async function renameItem(it) {
    const v = await promptBox('Rename file', it.name, 'File name', 'Save'); if (!v || v === it.name) return;
    await run(() => patch(it, { name: v }), 'Renamed');
  }

  function moveItems(items) {
    const cur = items.length === 1 ? items[0].folder : '';
    const sh = sheet(`<h3>Move ${items.length === 1 ? 'file' : items.length + ' files'} to…</h3><div class="vt-ttl">${folderList().map((f) => `<button class="vt-chip ${f === cur ? 'on' : ''}" data-f="${esc(f)}">${ic('folder', 14)}${esc(f)}</button>`).join('')}</div><input class="ui-input" id="vtNewF" placeholder="…or type a new folder name" maxlength="40"><div class="ui-row"><button class="ui-btn alt" data-x="0">Cancel</button><button class="ui-btn" data-x="1">Move</button></div>`);
    let pick = cur;
    sh.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => { pick = b.dataset.f; sh.querySelectorAll('[data-f]').forEach((x) => x.classList.toggle('on', x === b)); sh.querySelector('#vtNewF').value = ''; }));
    sh.querySelector('[data-x="0"]').onclick = closeSheet;
    sh.querySelector('[data-x="1"]').onclick = async () => {
      const f = (sh.querySelector('#vtNewF').value.trim() || pick); if (!f) return;
      closeSheet(); if (!folderList().includes(f)) { st.customFolders.push(f); saveFolders(); }
      await run(() => patch(items, { folder: f }), 'Moved to ' + f); if (st.selMode) exitSel();
    };
  }

  async function newFolder() {
    const v = await promptBox('New folder', '', 'Folder name', 'Create', { max: 40 }); if (!v) return;
    if (folderList().some((f) => f.toLowerCase() === v.toLowerCase())) { toast('Folder already exists'); st.folder = folderList().find((f) => f.toLowerCase() === v.toLowerCase()); st.view = 'files'; renderAll(); return; }
    st.customFolders.push(v); saveFolders(); st.view = 'files'; st.folder = v; renderAll();
  }

  function folderOptions() {
    const f = st.folder;
    const sh = sheet(`<h3>${esc(f)}</h3><button class="ui-act" data-a="rn">${ic('edit', 18)}Rename folder</button><button class="ui-act danger" data-a="del">${ic('trash', 18)}Delete folder (files move to Uploads)</button>`);
    sh.querySelector('[data-a="rn"]').onclick = async () => {
      closeSheet(); const v = await promptBox('Rename folder', f, 'Folder name', 'Save', { max: 40 }); if (!v || v === f) return;
      if (folderList().some((x) => x.toLowerCase() === v.toLowerCase() && x !== f)) { toast('Folder already exists'); return; }
      const items = st.items.filter((i) => i.folder === f);
      await run(async () => { await patch(items, { folder: v }); st.customFolders = st.customFolders.filter((x) => x !== f).concat(v); saveFolders(); st.folder = v; }, 'Folder renamed');
    };
    sh.querySelector('[data-a="del"]').onclick = async () => {
      closeSheet(); const items = st.items.filter((i) => i.folder === f);
      if (!(await confirmBox('Delete folder?', items.length ? items.length + ' file(s) will be moved to Uploads.' : 'The empty folder will be removed.', 'Delete folder', true))) return;
      await run(async () => { await patch(items, { folder: 'Uploads' }); st.customFolders = st.customFolders.filter((x) => x !== f); saveFolders(); st.folder = 'All'; }, 'Folder deleted');
    };
  }

  function details(it) {
    const row = (k, v) => `<div class="vt-d"><span>${k}</span><b>${v}</b></div>`;
    sheet(`<h3>${esc(it.name)}</h3>${row('Type', esc(it.mime_type || 'Unknown'))}${row('Size', fmtSize(it.size_bytes) + ' (' + Number(it.size_bytes).toLocaleString() + ' bytes)')}${row('Folder', esc(it.folder))}${row('Uploaded', fmtDateTime(it.created_at))}${row('Source', it.source === 'scan' ? 'SmartScan' : 'Upload')}${it.pages ? row('Pages', it.pages) : ''}${it.trashed_at ? row('In trash since', fmtDateTime(it.trashed_at)) : ''}<div class="ui-row"><button class="ui-btn alt" onclick="UI.closeSheet()">Close</button></div>`);
  }

  function itemMenu(id) {
    const it = byId(id); if (!it) return;
    const a = (k, i, l, c) => `<button class="ui-act ${c || ''}" data-a="${k}">${ic(i, 18)}${l}</button>`;
    const body = it.trashed_at
      ? a('open', 'eye', 'Preview') + a('restore', 'restore', 'Restore') + a('info', 'info', 'Details') + a('forever', 'trash', 'Delete forever', 'danger')
      : a('open', 'eye', 'Open / preview') + a('star', 'star', it.starred ? 'Remove star' : 'Add star') + a('download', 'download', 'Download') + a('share', 'share', 'Share link') + a('rename', 'edit', 'Rename') + a('move', 'folder', 'Move to folder') + a('info', 'info', 'Details') + a('trash', 'trash', 'Move to trash', 'danger');
    const sh = sheet(`<h3>${esc(it.name)}</h3>${body}`);
    const map = { open: () => openViewer(id), star: () => starItems([it]), download: () => downloadItems([it]), share: () => shareItem(it), rename: () => renameItem(it), move: () => moveItems([it]), info: () => details(it), trash: () => trashItems([it]), restore: () => restoreItems([it]), forever: () => foreverItems([it]) };
    sh.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => { closeSheet(); map[b.dataset.a](); }));
  }

  function fabMenu() {
    prewarmScanner();
    const a = (k, i, l) => `<button class="ui-act" data-a="${k}">${ic(i, 20)}${l}</button>`;
    const sh = sheet(`<h3>Add to vault</h3>${a('adv', 'scan', 'Scan document (SmartScan)')}${a('pick', 'upload', 'Upload files')}${a('cam', 'camera', 'Take photo')}${a('scan', 'camera', 'Quick scan')}${a('folder', 'folderPlus', 'New folder')}`);
    sh.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => { closeSheet(); ({ pick: () => $('vtFile').click(), cam: () => $('vtCam').click(), scan: () => (window.Scan ? Scan.open() : openScanner()), adv: () => openScanner(), folder: newFolder })[b.dataset.a](); }));
  }

  // ---------- viewer ----------
  const vw = { list: [], i: 0, tok: 0 };
  function openViewer(id) {
    const list = visible(); const i = list.findIndex((x) => x.id === id); if (i < 0) return;
    vw.list = list; vw.i = i;
    let ov = $('vtViewer');
    if (!ov) {
      ov = document.createElement('div'); ov.id = 'vtViewer'; ov.className = 'vt-viewer';
      ov.innerHTML = '<div class="vt-vbar"><button data-v="close" aria-label="Close"></button><div class="vt-vt"><b id="vtVName"></b><span id="vtVCount"></span></div><div class="vt-vacts" id="vtVActs"></div></div><div class="vt-vbody" id="vtVBody"></div><button class="vt-vnav l" data-v="prev" aria-label="Previous"></button><button class="vt-vnav r" data-v="next" aria-label="Next"></button>';
      document.body.appendChild(ov);
      ov.querySelector('[data-v="close"]').innerHTML = ic('x', 22); ov.querySelector('[data-v="prev"]').innerHTML = ic('left', 26); ov.querySelector('[data-v="next"]').innerHTML = ic('right', 26);
      ov.addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (!b) return; const v = b.dataset.v; if (v === 'close') closeViewer(); else if (v === 'prev') nav(-1); else if (v === 'next') nav(1); else vAct(v); });
      let sx = 0, sy = 0;
      ov.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
      ov.addEventListener('touchend', (e) => { const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5 && !ov.querySelector('img.zoom')) nav(dx < 0 ? 1 : -1); }, { passive: true });
      document.addEventListener('keydown', (e) => { if (!$('vtViewer') || !$('vtViewer').classList.contains('open') || $('uiModal')) return; if (e.key === 'Escape') closeViewer(); else if (e.key === 'ArrowLeft') nav(-1); else if (e.key === 'ArrowRight') nav(1); });
    }
    if (!ov.classList.contains('open')) layerOpen('viewer', hideViewer);
    ov.classList.add('open'); document.body.classList.add('no-scroll'); viewerRender();
  }
  function closeViewer() { layerClose('viewer'); }
  function hideViewer() { const ov = $('vtViewer'); if (ov) { ov.classList.remove('open'); const b = $('vtVBody'); if (b) b.innerHTML = ''; } document.body.classList.remove('no-scroll'); vw.tok++; }
  function nav(d) { const n = vw.i + d; if (n < 0 || n >= vw.list.length) return; vw.i = n; viewerRender(); }
  function vAct(v) {
    const it = vw.list[vw.i]; if (!it) return;
    if (v === 'star') { starItems([it]).then(viewerActs); }
    else if (v === 'download') downloadItems([it]);
    else if (v === 'share') shareItem(it);
    else if (v === 'more') itemMenu(it.id);
  }
  function viewerActs() {
    const it = vw.list[vw.i]; if (!it) return;
    $('vtVActs').innerHTML = it.trashed_at ? `<button data-v="more">${ic('more', 20)}</button>` : `<button data-v="star" class="${it.starred ? 'on' : ''}">${ic('star', 20)}</button><button data-v="download">${ic('download', 20)}</button><button data-v="share">${ic('share', 20)}</button><button data-v="more">${ic('more', 20)}</button>`;
  }
  async function viewerRender() {
    const it = vw.list[vw.i]; if (!it) return; const tok = ++vw.tok, k = kind(it);
    $('vtVName').textContent = it.name; $('vtVCount').textContent = (vw.i + 1) + ' / ' + vw.list.length; viewerActs();
    const ov = $('vtViewer'); ov.querySelector('[data-v="prev"]').style.display = vw.i > 0 ? '' : 'none'; ov.querySelector('[data-v="next"]').style.display = vw.i < vw.list.length - 1 ? '' : 'none';
    const body = $('vtVBody'); body.innerHTML = '<div class="vt-vmsg">Loading…</div>';
    try {
      const u = await signedUrl(it); if (tok !== vw.tok) return;
      if (k === 'image') { body.innerHTML = '<img alt="" src="' + u + '">'; const im = body.querySelector('img'); im.addEventListener('click', () => im.classList.toggle('zoom')); im.onerror = () => { body.innerHTML = '<div class="vt-vmsg">Could not display this image.</div>'; }; }
      else if (k === 'video') body.innerHTML = '<video controls playsinline src="' + u + '"></video>';
      else if (k === 'audio') body.innerHTML = '<div class="vt-vmsg"><div style="font-size:3rem;margin-bottom:14px">♪</div><audio controls src="' + u + '"></audio></div>';
      else if (k === 'pdf') body.innerHTML = '<iframe title="PDF" src="' + u + '"></iframe><a class="vt-vopen" href="' + u + '" target="_blank" rel="noopener">Open in new tab</a>';
      else if (k === 'text' && it.size_bytes <= 1048576) { const r = await fetch(u); const t = await r.text(); if (tok !== vw.tok) return; body.innerHTML = '<pre class="vt-vtext"></pre>'; body.querySelector('pre').textContent = t; }
      else body.innerHTML = '<div class="vt-vmsg">' + KL[k] + '<br><br>No preview for this file type.<br><br><button class="ui-btn" data-v="download" style="max-width:200px;margin:auto">' + ic('download', 18) + ' Download</button></div>';
    } catch (e) { if (tok === vw.tok) body.innerHTML = '<div class="vt-vmsg">' + esc(e.message) + '</div>'; }
  }

  // ---------- back-button layers ----------
  const layers = [];
  function layerOpen(name, fn) { layers.push({ name, fn }); try { history.pushState({ vt: name }, ''); } catch (_) {} }
  function layerClose(name) {
    const top = layers[layers.length - 1];
    if (top && top.name === name) { try { history.back(); } catch (_) { layers.pop(); top.fn(); } return; }
    const i = layers.findIndex((l) => l.name === name); if (i >= 0) { const l = layers.splice(i, 1)[0]; l.fn(); }
  }
  window.addEventListener('popstate', () => { const l = layers.pop(); if (l) l.fn(); });

  // ---------- SmartScan -> Cloud list sync ----------
  // SmartScan keeps its documents on this device (localStorage, one store per account). Every unlocked document is
  // turned into a PDF and uploaded to the "Scans" folder so it shows up in the cloud list like any other file.
  const scanStoreKey = () => 'smartscan_pro_v2_' + st.uk;
  const syncKey = () => 'vault_scansync_' + st.uk;
  const autoKey = () => 'vault_autoscan_' + st.uk;
  function loadSync() { try { syncMap = JSON.parse(localStorage.getItem(syncKey())) || {}; } catch (_) { syncMap = {}; } syncUk = st.uk; }
  function saveSync() { try { localStorage.setItem(syncKey(), JSON.stringify(syncMap)); } catch (_) {} }
  function autoScanOn() { try { return localStorage.getItem(autoKey()) !== '0'; } catch (_) { return true; } }
  function setAutoScan(on) { try { localStorage.setItem(autoKey(), on ? '1' : '0'); } catch (_) {} refreshPending(); renderBanner(); if (on) syncScans(); }
  function scanStoreGet() { try { const s = JSON.parse(localStorage.getItem(scanStoreKey())); return s && typeof s === 'object' ? Object.assign({ docs: [] }, s) : { docs: [] }; } catch (_) { return { docs: [] }; } }
  function scanStoreSet(o) { try { localStorage.setItem(scanStoreKey(), JSON.stringify(o)); return true; } catch (_) { return false; } }
  const setCalls = new Map();
  // asks the SmartScan screen to change a setting / clear scans live; resolves false if it did not answer
  async function scannerCall(payload) {
    try { await prewarmScanner(); } catch (_) { return false; }
    const fr = $('vtScanFrame'); if (!fr) return false;
    if (!fr._ready) await new Promise((r) => { fr.addEventListener('load', r, { once: true }); setTimeout(r, 6000); });
    if (!fr._ready) return false;
    const id = newId();
    return new Promise((res) => {
      setCalls.set(id, res); setTimeout(() => { if (setCalls.delete(id)) res(false); }, 5000);
      try { fr.contentWindow.postMessage(Object.assign({ type: 'cv:settings', id }, payload), location.origin); } catch (_) { setCalls.delete(id); res(false); }
    });
  }
  function scanDocs() { if (!st.uk) return []; try { const s = JSON.parse(localStorage.getItem(scanStoreKey())); return s && Array.isArray(s.docs) ? s.docs : []; } catch (_) { return []; } }
  const syncable = (d) => d && d.id && !/^tmp_/.test(d.id) && !d.locked && Array.isArray(d.pages) && d.pages.length > 0;
  const inQueue = (id) => st.uploads.some((x) => x.meta && x.meta.docId === id);
  const pendingScans = () => { if (syncUk !== st.uk) loadSync(); return scanDocs().filter((d) => syncable(d) && !syncMap[d.id] && !inQueue(d.id)); };
  function refreshPending() { try { pendCount = pendingScans().length; } catch (_) { pendCount = 0; } renderBanner(); }
  const normName = (s) => String(s || '').toLowerCase().replace(/\.pdf$/, '').replace(/[^a-z0-9]+/g, '');
  const cleanName = (s) => (String(s || 'Scan').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Scan');
  const loadImg = (u) => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('Could not read a scanned page')); im.src = u; });

  async function pagesToPdf(pages) {
    if (!window.Scan || !Scan.makePdf) throw new Error('PDF builder is not ready');
    const items = [];
    for (const u of pages) {
      const im = await loadImg(u), w = im.naturalWidth, h = im.naturalHeight;
      if (/^data:image\/jpe?g;base64,/i.test(u)) {
        const bin = atob(u.slice(u.indexOf(',') + 1)), bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        items.push({ width: w, height: h, jpeg: bytes });
      } else {
        const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.drawImage(im, 0, 0); items.push(c);
      }
    }
    return Scan.makePdf(items);
  }

  async function syncScans(force) {
    if (!st.uk || !st.loaded || st.offline) return;
    if (!force && !autoScanOn()) { refreshPending(); return; }
    if (syncing) { syncAgain = true; return; }
    syncing = true; const uk = st.uk;
    try {
      const todo = pendingScans();
      for (const d of todo) {
        if (uk !== st.uk) break;
        // already in the cloud (saved earlier with "Save to Cloud Files")? just link it, don't upload twice
        const dup = st.items.find((i) => i.source === 'scan' && i.pages === d.pages.length && normName(String(i.name)) === normName(d.title));
        if (dup) { syncMap[d.id] = { cid: dup.id }; saveSync(); continue; }
        try {
          const blob = await pagesToPdf(d.pages), title = cleanName(d.title);
          const res = await enqueue([{ file: new File([blob], title + '.pdf', { type: 'application/pdf' }), meta: { source: 'scan', folder: 'Scans', pages: d.pages.length, docId: d.id } }]);
          if (res.ok) toast('“' + title + '” added to your cloud list');
        } catch (e) { toast((e && e.message) || 'Could not save a scan to the cloud'); }
      }
    } finally {
      syncing = false; refreshPending(); renderAll();
      if (syncAgain) { syncAgain = false; syncScans(); }
    }
  }

  // first page of a synced scan as the list thumbnail
  async function smallThumb(u) {
    const im = await loadImg(u), k = Math.min(1, 140 / Math.max(im.naturalWidth, im.naturalHeight)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(im.naturalWidth * k)); c.height = Math.max(1, Math.round(im.naturalHeight * k));
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); return c.toDataURL('image/jpeg', 0.7);
  }
  async function localThumbs(els) {
    if (!els || !els.length) return;
    const rev = {}; Object.keys(syncMap).forEach((k) => { const m = syncMap[k]; if (m && m.cid) rev[m.cid] = k; });
    const paint = (t, u) => { if (t.isConnected) { t.style.backgroundImage = 'url("' + u + '")'; t.textContent = ''; t.classList.add('img'); } };
    const miss = [];
    els.forEach((t) => { const did = rev[t.dataset.scanthumb]; if (!did) return; const u = thumbCache.get(did); if (u) paint(t, u); else miss.push([t, did]); });
    if (!miss.length) return;
    const docs = scanDocs();
    for (const [t, did] of miss) {
      const d = docs.find((x) => x.id === did); if (!d || !d.pages || !d.pages[0]) continue;
      try { let u = thumbCache.get(did); if (!u) { u = await smallThumb(d.pages[0]); thumbCache.set(did, u); } paint(t, u); } catch (_) {}
    }
  }

  // ---------- SmartScan bridge ----------
  function buildScanner() {
    let ov = $('vtScanner'); if (ov) return ov;
    ov = document.createElement('div'); ov.id = 'vtScanner'; ov.className = 'vt-scanner';
    ov.innerHTML = '<div class="vt-sbar"><button class="vt-sback" id="vtScanClose" aria-label="Back to Cloud Vault">' + ic('left', 20) + '<span>Cloud Vault</span></button><b id="vtScanTitle">SmartScan</b><span class="vt-ssaved" id="vtScanSaved"></span></div><div class="vt-sload" id="vtScanLoad"><i></i><span>Loading scanner…</span></div><iframe id="vtScanFrame" title="SmartScan" allow="camera; clipboard-write; fullscreen"></iframe>';
    document.body.appendChild(ov);
    $('vtScanClose').addEventListener('click', closeScanner);
    $('vtScanFrame').addEventListener('load', () => { $('vtScanFrame')._ready = true; const l = $('vtScanLoad'); if (l) l.classList.add('done'); });
    return ov;
  }
  async function prewarmScanner() {
    let uk; try { uk = await ensureUser(); } catch (_) { return; }
    buildScanner(); const fr = $('vtScanFrame');
    if (!fr.getAttribute('src') || fr.dataset.u !== uk) { const l = $('vtScanLoad'); if (l) l.classList.remove('done'); fr.dataset.u = uk; fr._ready = false; fr.setAttribute('src', './scanner.html?embed=1&u=' + encodeURIComponent(uk)); }
  }
  function scannerTab(tab) {
    const fr = $('vtScanFrame'); if (!fr) return;
    const send = () => { try { fr.contentWindow.postMessage({ type: 'cv:tab', tab }, location.origin); } catch (_) {} };
    if (fr._ready) send(); else fr.addEventListener('load', send, { once: true });
  }
  // openScanner() opens SmartScan; openScanner('me') opens the scan settings (they live in Cloud Vault now)
  async function openScanner(tab) {
    tab = tab === 'me' ? 'me' : 'home';
    await prewarmScanner(); const ov = $('vtScanner'); if (!ov) return;
    const ttl = $('vtScanTitle'); if (ttl) ttl.textContent = tab === 'me' ? 'Scan settings' : 'SmartScan';
    scannerTab(tab);
    if (!ov.classList.contains('open')) layerOpen('scanner', hideScanner);
    const sv = $('vtScanSaved'); if (sv) sv.textContent = '';
    ov.classList.add('open'); document.body.classList.add('no-scroll');
  }
  function closeScanner() { layerClose('scanner'); }
  function hideScanner() { const ov = $('vtScanner'); if (ov) ov.classList.remove('open'); document.body.classList.remove('no-scroll'); refreshPending(); if (st.loaded) loadList(true); }
  window.addEventListener('message', async (e) => {
    if (e.origin !== location.origin) return;
    const fr = $('vtScanFrame'); if (!fr || e.source !== fr.contentWindow) return;
    const d = e.data || {};
    if (d.type === 'cv:upload' && Array.isArray(d.files)) {
      const res = await enqueue(d.files.map((f) => ({ file: new File([f.blob], f.name, { type: f.mime || 'application/pdf' }), meta: { source: 'scan', folder: 'Scans', pages: f.pages || null, docId: f.docId || null } })));
      try { fr.contentWindow.postMessage({ type: 'cv:result', id: d.id, ok: res.ok, failed: res.failed }, location.origin); } catch (_) {}
      const sv = $('vtScanSaved'); if (sv && res.ok) { sv.innerHTML = ic('check', 14) + ' Saved to Scans'; clearTimeout(sv._t); sv._t = setTimeout(() => { sv.textContent = ''; }, 6000); }
    } else if (d.type === 'cv:changed') { refreshPending(); syncScans(); if (window.Settings) Settings.refresh(); }
    else if (d.type === 'cv:settings-done') { const r = setCalls.get(d.id); if (r) { setCalls.delete(d.id); r(true); } }
    else if (d.type === 'cv:close') closeScanner();
  });

  // ---------- events ----------
  function bindRoot() {
    root.addEventListener('click', (e) => {
      if (suppressClick) { suppressClick = false; return; }
      const t = e.target;
      const view = t.closest('[data-view]'); if (view) { st.view = view.dataset.view; st.sel.clear(); if (st.view !== 'files') st.folder = 'All'; renderAll(); return; }
      const fo = t.closest('[data-folder]'); if (fo) { st.folder = fo.dataset.folder; renderAll(); return; }
      const menu = t.closest('[data-menu]'); if (menu) { e.stopPropagation(); itemMenu(menu.dataset.menu); return; }
      const act = t.closest('[data-act]');
      if (act) {
        const a = act.dataset.act, uid = act.dataset.uid;
        switch (a) {
          case 'layout': st.layout = st.layout === 'grid' ? 'list' : 'grid'; savePrefs(); renderAll(); break;
          case 'select': st.selMode ? exitSel() : enterSel(); break;
          case 'refresh': loadList(); break;
          case 'syncscans': syncScans(true); break;
          case 'scanset': window.Settings ? Settings.open() : openScanner('me'); break;
          case 'fab': fabMenu(); break;
          case 'pick': $('vtFile').click(); break;
          case 'newfolder': newFolder(); break;
          case 'folderopts': folderOptions(); break;
          case 'emptytrash': foreverItems(trashed()); break;
          case 'cancelup': { const u = st.uploads.find((x) => x.id === uid); if (u) { u.cancelled = true; if (u.meta && u.meta.docId) { syncMap[u.meta.docId] = { skip: 1 }; saveSync(); refreshPending(); } if (u.state === 'up' && u.abort) u.abort(); else { u.state = 'err'; finishBatch(u, false); dismissUpload(uid); } } break; }
          case 'retry': { const u = st.uploads.find((x) => x.id === uid); if (u) { u.state = 'queue'; u.err = ''; u.p = 0; u.cancelled = false; renderUploads(); pump(); } break; }
          case 'dismiss': dismissUpload(uid); break;
          case 'selexit': exitSel(); break;
          case 'selall': visible().forEach((i) => st.sel.add(i.id)); renderList(); renderSelBar(); break;
          case 'b_star': starItems(selItems()); break;
          case 'b_move': moveItems(selItems()); break;
          case 'b_download': downloadItems(selItems()); break;
          case 'b_trash': trashItems(selItems()); break;
          case 'b_restore': restoreItems(selItems()); break;
          case 'b_delete': foreverItems(selItems()); break;
        }
        return;
      }
      const item = t.closest('.vt-item'); if (item) { const id = item.dataset.id; if (st.selMode) toggleSel(id); else openViewer(id); }
    });
    // long press -> select mode
    let lp = 0, lx = 0, ly = 0;
    root.addEventListener('pointerdown', (e) => { const it = e.target.closest('.vt-item'); if (!it || e.target.closest('[data-menu]') || st.selMode) return; lx = e.clientX; ly = e.clientY; lp = setTimeout(() => { suppressClick = true; enterSel(it.dataset.id); if (navigator.vibrate) try { navigator.vibrate(15); } catch (_) {} }, 480); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => root.addEventListener(ev, () => { clearTimeout(lp); }));
    root.addEventListener('pointermove', (e) => { if (lp && (Math.abs(e.clientX - lx) > 8 || Math.abs(e.clientY - ly) > 8)) clearTimeout(lp); });
    root.addEventListener('contextmenu', (e) => { if (e.target.closest('.vt-item')) { e.preventDefault(); const it = e.target.closest('.vt-item'); if (!st.selMode) itemMenu(it.dataset.id); } });
  }

  function bindGlobal() {
    let drag = 0;
    const active = () => root && root.offsetParent !== null && !$('vtViewer')?.classList.contains('open');
    const ovl = () => { let o = $('vtDrop'); if (!o) { o = document.createElement('div'); o.id = 'vtDrop'; o.className = 'vt-drop'; o.innerHTML = ic('upload', 44) + '<b>Drop files to upload</b>'; document.body.appendChild(o); } return o; };
    window.addEventListener('dragenter', (e) => { if (!active() || !(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'))) return; drag++; ovl().classList.add('on'); });
    window.addEventListener('dragleave', () => { if (drag > 0 && --drag === 0) ovl().classList.remove('on'); });
    window.addEventListener('dragover', (e) => { if (active()) e.preventDefault(); });
    window.addEventListener('drop', (e) => { if (!active()) return; e.preventDefault(); drag = 0; ovl().classList.remove('on'); const f = Array.from((e.dataTransfer && e.dataTransfer.files) || []); if (f.length) uploadFiles(f, { source: 'upload', folder: curFolder() }); });
    window.addEventListener('paste', (e) => { if (!active() || /input|textarea/i.test((document.activeElement || {}).tagName || '')) return; const f = Array.from((e.clipboardData && e.clipboardData.files) || []); if (f.length) { e.preventDefault(); uploadFiles(f.map((x, i) => (x.name && x.name !== 'image.png' ? x : new File([x], 'pasted-' + Date.now() + '-' + (i + 1) + '.' + ((x.type.split('/')[1] || 'png')), { type: x.type }))), { source: 'upload', folder: curFolder() }); } });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && st.loaded && st.email && Date.now() - st.lastLoad > 60000 && active()) loadList(true); });
    window.addEventListener('online', () => { if (st.email && active()) loadList(true); });
  }

  // ---------- public API ----------
  function mount(el) { root = el; loadPrefs(); bindRoot(); bindGlobal(); }
  function onShow() { ensureUser().then(() => { renderAll(); if (!st.loading && (!st.lastLoad || Date.now() - st.lastLoad > 30000)) loadList(true); }).catch(() => renderAll()); }
  function reset() { closeSheet(); layers.length = 0; if (window.Settings) Settings.hide(); hideViewer(); const so = $('vtScanner'); if (so) so.classList.remove('open'); document.body.classList.remove('no-scroll'); const fr = $('vtScanFrame'); if (fr) { fr.removeAttribute('src'); delete fr.dataset.u; } st.email = ''; st.uk = ''; st.items = []; st.loaded = false; st.lastLoad = 0; st.sel.clear(); st.selMode = false; st.uploads = []; st.urlCache.clear(); syncMap = {}; syncUk = ''; pendCount = 0; thumbCache.clear(); if (root) root.innerHTML = ''; }

  window.Vault = { mount, onShow, reset, openScanner, scanStoreGet, scanStoreSet, scannerCall, userKey: ensureUser, layerOpen, layerClose, usage: () => ({ used: st.items.reduce((s, i) => s + (Number(i.size_bytes) || 0), 0), quota: QUOTA }), uploadFiles, autoScan: autoScanOn, setAutoScan, syncScans, refresh: () => loadList(), pickFiles: () => { const f = $('vtFile'); if (f) f.click(); } };
})();
