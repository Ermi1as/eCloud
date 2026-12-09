/* Cloud Files — private per-user file storage on Supabase Storage + SmartScan bridge.
 * Loaded by index.html after the main script. Uses the app's globals:
 *   CLOUD_SYNC_CFG (Supabase url + anon key), currentUserEmail, showToast, switchTab.
 * Setup: run SUPABASE_SETUP.sql once in the Supabase SQL editor.
 */
(function () {
  'use strict';

  const BUCKET = 'galmee_files';
  const TABLE = 'galmee_files';
  const QUOTA_BYTES = 1024 * 1024 * 1024;      // Supabase free plan storage (display only)
  const MAX_FILE_BYTES = 50 * 1024 * 1024;     // matches bucket file_size_limit
  const DEFAULT_FOLDERS = ['Uploads', 'Scans', 'Receipts', 'Documents'];
  const SIGN_TTL = 3600;                       // preview/download links: 1 hour
  const SHARE_TTL = 7 * 24 * 3600;             // share links: 7 days

  const st = { uk: '', email: '', items: [], loaded: false, loading: false, error: '', folder: 'All', q: '', sort: 'new', uploads: [], urlCache: new Map() };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const toast = (m) => { try { showToast(m); } catch (_) { console.log(m); } };

  // ---------- config / http ----------
  const cfg = () => (typeof CLOUD_SYNC_CFG !== 'undefined' ? CLOUD_SYNC_CFG : { url: '', anonKey: '' });
  const base = () => String(cfg().url || '').replace(/\/+$/, '');
  const hdr = (extra) => Object.assign({ apikey: cfg().anonKey, Authorization: 'Bearer ' + cfg().anonKey }, extra || {});
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

  async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function friendlyError(status, body) {
    let msg = '';
    try { const j = JSON.parse(body); msg = j.message || j.error || j.hint || ''; } catch (_) { msg = String(body || '').slice(0, 160); }
    if (status === 404 || /bucket not found|relation .* does not exist|PGRST205|Could not find the table/i.test(msg + ' ')) {
      return 'Cloud storage is not set up yet. Run SUPABASE_SETUP.sql in your Supabase SQL editor.';
    }
    if (status === 413 || /exceeded the maximum allowed size/i.test(msg)) return 'File is larger than 50 MB.';
    if (status === 401 || status === 403) return 'Cloud storage refused the request (check the Supabase key and policies).';
    return msg || ('Request failed (' + status + ')');
  }

  async function rest(path, opts) {
    const r = await fetch(base() + '/rest/v1/' + path, Object.assign({}, opts, { headers: hdr(Object.assign({ 'Content-Type': 'application/json' }, (opts && opts.headers) || {})) }));
    if (!r.ok) throw new Error(friendlyError(r.status, await r.text().catch(() => '')));
    return r;
  }

  // ---------- data layer ----------
  async function ensureUser() {
    const email = (typeof currentUserEmail !== 'undefined' ? currentUserEmail : '').trim().toLowerCase();
    if (!email) throw new Error('Sign in first');
    if (email !== st.email) {
      st.email = email; st.uk = (await sha256Hex('galmee-files:' + email)).slice(0, 40);
      st.items = []; st.loaded = false; st.folder = 'All'; st.q = ''; st.urlCache.clear();
    }
    return st.uk;
  }

  async function loadList() {
    await ensureUser();
    st.loading = true; st.error = ''; render();
    try {
      const r = await rest(TABLE + '?user_key=eq.' + encodeURIComponent(st.uk) + '&select=*&order=created_at.desc&limit=2000');
      st.items = await r.json(); st.loaded = true;
    } catch (e) {
      st.error = (e && e.message) || 'Could not load files';
      if (/Failed to fetch|NetworkError|Load failed/i.test(st.error)) st.error = 'You appear to be offline. Files will load when you reconnect.';
    } finally { st.loading = false; render(); }
  }

  function xhrUpload(path, file, onProgress) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', base() + '/storage/v1/object/' + BUCKET + '/' + encPath(path));
      const h = hdr({ 'x-upsert': 'false', 'cache-control': 'max-age=3600', 'Content-Type': file.type || 'application/octet-stream' });
      Object.keys(h).forEach((k) => x.setRequestHeader(k, h[k]));
      x.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
      x.onload = () => (x.status >= 200 && x.status < 300 ? resolve() : reject(new Error(friendlyError(x.status, x.responseText))));
      x.onerror = () => reject(new Error('Network error'));
      x.ontimeout = () => reject(new Error('Upload timed out'));
      x.timeout = 10 * 60 * 1000;
      x.send(file);
    });
  }

  const safeName = (n) => String(n || 'file').normalize('NFKD').replace(/[^\w.\-]+/g, '_').replace(/_+/g, '_').slice(-80) || 'file';
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : 'f' + Date.now() + Math.random().toString(16).slice(2));

  function uniqueName(name, folder) {
    const taken = new Set(st.items.filter((i) => i.folder === folder).map((i) => i.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    const dot = name.lastIndexOf('.'); const stem = dot > 0 ? name.slice(0, dot) : name; const ext = dot > 0 ? name.slice(dot) : '';
    for (let n = 2; n < 1000; n++) { const c = stem + ' (' + n + ')' + ext; if (!taken.has(c.toLowerCase())) return c; }
    return stem + '-' + Date.now() + ext;
  }

  async function uploadOne(file, meta, onProgress) {
    await ensureUser();
    if (file.size > MAX_FILE_BYTES) throw new Error('"' + file.name + '" is larger than 50 MB.');
    if (file.size === 0) throw new Error('"' + file.name + '" is empty.');
    const id = newId();
    const folder = (meta && meta.folder) || 'Uploads';
    const name = uniqueName(file.name || 'file', folder);
    const path = st.uk + '/' + new Date().getFullYear() + '/' + id + '_' + safeName(name);
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await xhrUpload(path, file, onProgress); lastErr = null; break; }
      catch (e) { lastErr = e; if (!/Network error|timed out/i.test(e.message)) break; await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); }
    }
    if (lastErr) throw lastErr;
    const row = { id, user_key: st.uk, name, folder, source: (meta && meta.source) || 'upload', mime_type: file.type || 'application/octet-stream', size_bytes: file.size, storage_path: path, pages: (meta && meta.pages) || null };
    try { await rest(TABLE, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(row) }); }
    catch (e) {
      // roll back the orphaned object so storage and index stay consistent
      fetch(base() + '/storage/v1/object/' + BUCKET, { method: 'DELETE', headers: hdr({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: [path] }) }).catch(() => {});
      throw e;
    }
    row.created_at = new Date().toISOString();
    st.items.unshift(row);
    return row;
  }

  async function signedUrl(item, opts) {
    const o = opts || {};
    const key = item.id + '|' + (o.download ? 'd' : '') + '|' + (o.ttl || SIGN_TTL);
    const hit = st.urlCache.get(key);
    if (hit && hit.exp > Date.now() + 60000) return hit.url;
    const ttl = o.ttl || SIGN_TTL;
    const r = await fetch(base() + '/storage/v1/object/sign/' + BUCKET + '/' + encPath(item.storage_path), { method: 'POST', headers: hdr({ 'Content-Type': 'application/json' }), body: JSON.stringify({ expiresIn: ttl }) });
    if (!r.ok) throw new Error(friendlyError(r.status, await r.text().catch(() => '')));
    const j = await r.json();
    let url = base() + '/storage/v1' + j.signedURL;
    if (o.download) url += (url.includes('?') ? '&' : '?') + 'download=' + encodeURIComponent(item.name);
    st.urlCache.set(key, { url, exp: Date.now() + ttl * 1000 });
    return url;
  }

  async function removeItem(item) {
    const r = await fetch(base() + '/storage/v1/object/' + BUCKET, { method: 'DELETE', headers: hdr({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: [item.storage_path] }) });
    if (!r.ok) throw new Error(friendlyError(r.status, await r.text().catch(() => '')));
    await rest(TABLE + '?id=eq.' + encodeURIComponent(item.id) + '&user_key=eq.' + encodeURIComponent(st.uk), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    st.items = st.items.filter((i) => i.id !== item.id);
  }

  async function patchItem(item, patch) {
    await rest(TABLE + '?id=eq.' + encodeURIComponent(item.id) + '&user_key=eq.' + encodeURIComponent(st.uk), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch) });
    Object.assign(item, patch);
  }

  // ---------- formatting ----------
  const fmtSize = (n) => { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(0) + ' KB'; if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'; return (n / 1073741824).toFixed(2) + ' GB'; };
  const fmtDate = (s) => { try { return new Date(s).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); } catch (_) { return ''; } };
  const kind = (it) => { const m = (it.mime_type || '').toLowerCase(), n = (it.name || '').toLowerCase(); if (m.startsWith('image/')) return 'image'; if (m === 'application/pdf' || n.endsWith('.pdf')) return 'pdf'; if (m.startsWith('video/')) return 'video'; if (m.startsWith('audio/')) return 'audio'; if (/\.(docx?|rtf|odt)$/.test(n)) return 'doc'; if (/\.(xlsx?|csv|ods)$/.test(n)) return 'sheet'; if (/\.(zip|rar|7z|tar|gz)$/.test(n)) return 'zip'; return 'file'; };
  const KIND_COLOR = { image: '#0ea5e9', pdf: '#dc2626', video: '#7c3aed', audio: '#db2777', doc: '#2563eb', sheet: '#16a34a', zip: '#d97706', file: '#64748b' };
  const KIND_LABEL = { image: 'IMG', pdf: 'PDF', video: 'VID', audio: 'AUD', doc: 'DOC', sheet: 'XLS', zip: 'ZIP', file: 'FILE' };

  // ---------- styles ----------
  function injectStyles() {
    if ($('cfStyles')) return;
    const s = document.createElement('style'); s.id = 'cfStyles';
    s.textContent = `
    #view-files{padding-bottom:96px}
    .cf-bar{display:flex;gap:8px;margin-bottom:10px}
    .cf-btn{flex:1;border:none;border-radius:14px;padding:12px 10px;font-weight:700;font-size:.9rem;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:7px;background:var(--fab-bg);color:#fff}
    .cf-btn.alt{background:var(--card-bg);color:var(--text);border:1px solid var(--border)}
    .cf-btn:disabled{opacity:.55}
    .cf-usage{background:var(--card-bg);border:1px solid var(--border);border-radius:14px;padding:10px 12px;margin-bottom:10px;font-size:.8rem;color:var(--text-muted)}
    .cf-usage b{color:var(--text)}
    .cf-meter{height:6px;border-radius:6px;background:var(--border);margin-top:7px;overflow:hidden}
    .cf-meter i{display:block;height:100%;background:var(--fab-bg);border-radius:6px}
    .cf-tools{display:flex;gap:8px;margin-bottom:8px}
    .cf-search{flex:1;min-width:0;border:1px solid var(--border);background:var(--card-bg);color:var(--text);border-radius:12px;padding:10px 12px;font-size:.9rem}
    .cf-sort{border:1px solid var(--border);background:var(--card-bg);color:var(--text);border-radius:12px;padding:10px 8px;font-size:.85rem}
    .cf-chips{display:flex;gap:7px;overflow-x:auto;padding:2px 0 10px;scrollbar-width:none}
    .cf-chips::-webkit-scrollbar{display:none}
    .cf-chip{flex:0 0 auto;border:1px solid var(--border);background:var(--card-bg);color:var(--text);border-radius:999px;padding:7px 13px;font-size:.82rem;font-weight:600;cursor:pointer}
    .cf-chip.on{background:var(--fab-bg);color:#fff;border-color:var(--fab-bg)}
    .cf-item{display:flex;align-items:center;gap:12px;background:var(--card-bg);border:1px solid var(--border);border-radius:14px;padding:10px;margin-bottom:8px;box-shadow:var(--shadow)}
    .cf-thumb{width:48px;height:48px;border-radius:10px;flex:0 0 48px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:.72rem;overflow:hidden;background-size:cover;background-position:center;cursor:pointer}
    .cf-info{flex:1;min-width:0;cursor:pointer}
    .cf-name{font-weight:700;font-size:.92rem;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .cf-sub{font-size:.76rem;color:var(--text-muted);margin-top:2px}
    .cf-more{border:none;background:none;color:var(--text-muted);font-size:1.4rem;line-height:1;padding:6px 8px;cursor:pointer}
    .cf-empty,.cf-error{text-align:center;color:var(--text-muted);padding:34px 14px;font-size:.92rem}
    .cf-error{color:var(--expense)}
    .cf-up{background:var(--card-bg);border:1px solid var(--border);border-radius:12px;padding:9px 11px;margin-bottom:8px;font-size:.82rem;color:var(--text)}
    .cf-up .cf-meter{margin-top:6px}
    .cf-up.fail{border-color:var(--expense)}
    .cf-drop{outline:2px dashed var(--fab-bg);outline-offset:-6px}
    .cf-modal{position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:210;display:flex;align-items:flex-end;justify-content:center}
    .cf-sheet{width:100%;max-width:480px;max-height:92dvh;overflow:auto;background:var(--card-bg);color:var(--text);border-radius:22px 22px 0 0;padding:16px 16px calc(18px + env(safe-area-inset-bottom))}
    .cf-sheet h3{font-size:1.02rem;margin-bottom:10px;word-break:break-word}
    .cf-act{display:flex;align-items:center;gap:10px;width:100%;text-align:left;border:none;background:none;color:var(--text);padding:13px 6px;font-size:.95rem;font-weight:600;border-bottom:1px solid var(--border);cursor:pointer}
    .cf-act.danger{color:var(--expense)}
    .cf-prev{display:flex;align-items:center;justify-content:center;background:var(--bg);border-radius:12px;min-height:160px;margin-bottom:12px;overflow:hidden}
    .cf-prev img,.cf-prev video{max-width:100%;max-height:52dvh}
    .cf-prev iframe{width:100%;height:52dvh;border:0}
    .cf-input{width:100%;border:1px solid var(--border);background:var(--bg);color:var(--text);border-radius:12px;padding:12px;font-size:1rem;margin-bottom:10px}
    .cf-row{display:flex;gap:8px}
    #cfScanner{position:fixed;inset:0;z-index:200;background:#141619;display:none;flex-direction:column}
    #cfScanner.open{display:flex}
    #cfScanner .cf-sbar{display:flex;align-items:center;justify-content:space-between;color:#fff;padding:calc(8px + env(safe-area-inset-top)) 12px 8px;font-weight:700;font-size:.95rem}
    #cfScanner .cf-sbar button{background:rgba(255,255,255,.14);color:#fff;border:none;border-radius:10px;padding:8px 14px;font-weight:700}
    #cfScanner iframe{flex:1;width:100%;border:0;background:#141619}
    `;
    document.head.appendChild(s);
  }

  // ---------- rendering ----------
  function folderList() {
    const set = new Set(DEFAULT_FOLDERS); st.items.forEach((i) => i.folder && set.add(i.folder));
    return Array.from(set);
  }

  function visibleItems() {
    let list = st.items.slice();
    if (st.folder !== 'All') list = list.filter((i) => i.folder === st.folder);
    const q = st.q.trim().toLowerCase(); if (q) list = list.filter((i) => i.name.toLowerCase().includes(q));
    if (st.sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (st.sort === 'size') list.sort((a, b) => b.size_bytes - a.size_bytes);
    else if (st.sort === 'old') list.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    else list.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return list;
  }

  function render() {
    const root = $('cfRoot'); if (!root) return;
    const used = st.items.reduce((s, i) => s + (Number(i.size_bytes) || 0), 0);
    const pct = Math.min(100, (used / QUOTA_BYTES) * 100);
    const chips = ['All'].concat(folderList()).map((f) => `<button class="cf-chip ${st.folder === f ? 'on' : ''}" data-folder="${esc(f)}">${esc(f)}${f === 'All' ? ' (' + st.items.length + ')' : ''}</button>`).join('');
    const ups = st.uploads.map((u) => `<div class="cf-up ${u.err ? 'fail' : ''}"><div>${esc(u.name)} — ${u.err ? esc(u.err) : (u.done ? 'Uploaded' : Math.round(u.p * 100) + '%')}</div>${u.err || u.done ? '' : `<div class="cf-meter"><i style="width:${Math.round(u.p * 100)}%"></i></div>`}</div>`).join('');
    const list = visibleItems();
    let body;
    if (st.error && !st.items.length) body = `<div class="cf-error">${esc(st.error)}<br><br><button class="cf-btn alt" id="cfRetry" style="max-width:160px;margin:0 auto">Try again</button></div>`;
    else if (st.loading && !st.loaded) body = '<div class="cf-empty">Loading your files…</div>';
    else if (!list.length) body = `<div class="cf-empty">${st.items.length ? 'No files match.' : 'No files yet.<br>Upload a file or scan a document to store it safely in the cloud.'}</div>`;
    else body = list.map((it) => { const k = kind(it); return `<div class="cf-item" data-id="${esc(it.id)}"><div class="cf-thumb" data-open="${esc(it.id)}" data-thumb="${k === 'image' && it.size_bytes < 4e6 ? esc(it.id) : ''}" style="background-color:${KIND_COLOR[k]}">${KIND_LABEL[k]}</div><div class="cf-info" data-open="${esc(it.id)}"><div class="cf-name">${esc(it.name)}</div><div class="cf-sub">${fmtSize(it.size_bytes)} · ${fmtDate(it.created_at)} · ${esc(it.folder)}${it.pages ? ' · ' + it.pages + ' pg' : ''}</div></div><button class="cf-more" data-menu="${esc(it.id)}" aria-label="More">⋮</button></div>`; }).join('');

    root.innerHTML = `
      <div class="cf-bar">
        <button class="cf-btn" id="cfScanBtn"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="7" y1="12" x2="17" y2="12"/></svg>Scan document</button>
        <button class="cf-btn alt" id="cfUploadBtn"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>Upload</button>
        <input type="file" id="cfFileInput" multiple hidden>
      </div>
      <div class="cf-usage"><b>${fmtSize(used)}</b> of ${fmtSize(QUOTA_BYTES)} used · ${st.items.length} file${st.items.length === 1 ? '' : 's'}<div class="cf-meter"><i style="width:${pct.toFixed(1)}%"></i></div></div>
      ${ups}
      <div class="cf-tools"><input class="cf-search" id="cfSearch" type="search" placeholder="Search files" value="${esc(st.q)}"><select class="cf-sort" id="cfSort"><option value="new" ${st.sort === 'new' ? 'selected' : ''}>Newest</option><option value="old" ${st.sort === 'old' ? 'selected' : ''}>Oldest</option><option value="name" ${st.sort === 'name' ? 'selected' : ''}>Name</option><option value="size" ${st.sort === 'size' ? 'selected' : ''}>Size</option></select></div>
      <div class="cf-chips">${chips}</div>
      <div id="cfList">${body}</div>`;
    bind(root);
    lazyThumbs(root);
  }

  function lazyThumbs(root) {
    const els = root.querySelectorAll('[data-thumb]:not([data-thumb=""])');
    if (!els.length) return;
    const load = async (el) => {
      const it = st.items.find((i) => i.id === el.dataset.thumb); if (!it) return;
      try { const u = await signedUrl(it); el.style.backgroundImage = 'url("' + u + '")'; el.textContent = ''; } catch (_) {}
    };
    if (!('IntersectionObserver' in window)) { els.forEach(load); return; }
    const io = new IntersectionObserver((ents) => ents.forEach((e) => { if (e.isIntersecting) { io.unobserve(e.target); load(e.target); } }), { rootMargin: '120px' });
    els.forEach((el) => io.observe(el));
  }

  function bind(root) {
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
    on('cfScanBtn', 'click', openScanner);
    on('cfUploadBtn', 'click', () => $('cfFileInput').click());
    on('cfFileInput', 'change', (e) => { const f = Array.from(e.target.files || []); e.target.value = ''; if (f.length) uploadFiles(f, { source: 'upload', folder: st.folder === 'All' ? 'Uploads' : st.folder }); });
    on('cfRetry', 'click', loadList);
    on('cfSort', 'change', (e) => { st.sort = e.target.value; render(); });
    const search = $('cfSearch');
    if (search) search.addEventListener('input', (e) => { st.q = e.target.value; const pos = e.target.selectionStart; render(); const s2 = $('cfSearch'); if (s2) { s2.focus(); try { s2.setSelectionRange(pos, pos); } catch (_) {} } });
    root.querySelectorAll('[data-folder]').forEach((b) => b.addEventListener('click', () => { st.folder = b.dataset.folder; render(); }));
    root.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openPreview(b.dataset.open)));
    root.querySelectorAll('[data-menu]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openMenu(b.dataset.menu); }));
    // drag & drop (desktop)
    root.ondragover = (e) => { e.preventDefault(); root.classList.add('cf-drop'); };
    root.ondragleave = () => root.classList.remove('cf-drop');
    root.ondrop = (e) => { e.preventDefault(); root.classList.remove('cf-drop'); const f = Array.from((e.dataTransfer && e.dataTransfer.files) || []); if (f.length) uploadFiles(f, { source: 'upload', folder: st.folder === 'All' ? 'Uploads' : st.folder }); };
  }

  // ---------- modals ----------
  function closeModal() { const m = $('cfModal'); if (m) m.remove(); }
  function openModal(html) {
    closeModal();
    const m = document.createElement('div'); m.className = 'cf-modal'; m.id = 'cfModal';
    m.innerHTML = '<div class="cf-sheet">' + html + '</div>';
    m.addEventListener('click', (e) => { if (e.target === m) closeModal(); });
    document.body.appendChild(m);
    return m.firstElementChild;
  }

  function openMenu(id) {
    const it = st.items.find((i) => i.id === id); if (!it) return;
    const sh = openModal(`<h3>${esc(it.name)}</h3>
      <button class="cf-act" data-a="open">Open / preview</button>
      <button class="cf-act" data-a="download">Download</button>
      <button class="cf-act" data-a="share">Share link (7 days)</button>
      <button class="cf-act" data-a="rename">Rename</button>
      <button class="cf-act" data-a="move">Move to folder</button>
      <button class="cf-act danger" data-a="delete">Delete</button>`);
    sh.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => ({ open: () => openPreview(id), download: () => doDownload(it), share: () => doShare(it), rename: () => doRename(it), move: () => doMove(it), delete: () => doDelete(it) })[b.dataset.a]()));
  }

  async function openPreview(id) {
    const it = st.items.find((i) => i.id === id); if (!it) return;
    const k = kind(it);
    const sh = openModal(`<h3>${esc(it.name)}</h3><div class="cf-prev" id="cfPrev">Loading…</div><div class="cf-sub" style="margin-bottom:12px">${fmtSize(it.size_bytes)} · ${fmtDate(it.created_at)} · ${esc(it.folder)}</div><div class="cf-row"><button class="cf-btn" id="cfPDl">Download</button><button class="cf-btn alt" id="cfPMore">More</button></div>`);
    $('cfPDl').onclick = () => doDownload(it);
    $('cfPMore').onclick = () => openMenu(id);
    try {
      const u = await signedUrl(it); const box = $('cfPrev'); if (!box) return;
      if (k === 'image') box.innerHTML = '<img alt="" src="' + u + '">';
      else if (k === 'video') box.innerHTML = '<video controls src="' + u + '"></video>';
      else if (k === 'audio') box.innerHTML = '<audio controls src="' + u + '"></audio>';
      else if (k === 'pdf') box.innerHTML = '<iframe title="PDF" src="' + u + '"></iframe>';
      else box.textContent = 'No preview for this file type. Use Download.';
    } catch (e) { const box = $('cfPrev'); if (box) box.textContent = e.message; }
    return sh;
  }

  async function doDownload(it) {
    try { const u = await signedUrl(it, { download: true }); const a = document.createElement('a'); a.href = u; a.download = it.name; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove(); toast('Downloading ' + it.name); }
    catch (e) { toast(e.message); }
  }
  async function doShare(it) {
    try {
      const u = await signedUrl(it, { ttl: SHARE_TTL, download: false });
      closeModal();
      if (navigator.share) { try { await navigator.share({ title: it.name, url: u }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
      await navigator.clipboard.writeText(u); toast('Link copied — valid for 7 days');
    } catch (e) { toast(e.message || 'Could not create link'); }
  }
  function doRename(it) {
    const sh = openModal(`<h3>Rename</h3><input class="cf-input" id="cfRn" value="${esc(it.name)}" maxlength="120"><div class="cf-row"><button class="cf-btn alt" id="cfRnX">Cancel</button><button class="cf-btn" id="cfRnOk">Save</button></div>`);
    $('cfRnX').onclick = closeModal;
    $('cfRnOk').onclick = async () => { const v = $('cfRn').value.trim(); if (!v) return; try { await patchItem(it, { name: v }); closeModal(); render(); toast('Renamed'); } catch (e) { toast(e.message); } };
    setTimeout(() => { const i = $('cfRn'); if (i) { i.focus(); i.select(); } }, 50);
    return sh;
  }
  function doMove(it) {
    const chips = folderList().map((f) => `<button class="cf-chip ${f === it.folder ? 'on' : ''}" data-f="${esc(f)}" style="margin:0 6px 8px 0">${esc(f)}</button>`).join('');
    const sh = openModal(`<h3>Move to folder</h3><div style="margin-bottom:6px">${chips}</div><input class="cf-input" id="cfNf" placeholder="…or type a new folder name" maxlength="40"><div class="cf-row"><button class="cf-btn alt" id="cfMvX">Cancel</button><button class="cf-btn" id="cfMvOk">Move</button></div>`);
    let pick = it.folder;
    sh.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => { pick = b.dataset.f; sh.querySelectorAll('[data-f]').forEach((x) => x.classList.toggle('on', x === b)); $('cfNf').value = ''; }));
    $('cfMvX').onclick = closeModal;
    $('cfMvOk').onclick = async () => { const f = ($('cfNf').value.trim() || pick); try { await patchItem(it, { folder: f }); closeModal(); render(); toast('Moved to ' + f); } catch (e) { toast(e.message); } };
  }
  function doDelete(it) {
    openModal(`<h3>Delete file?</h3><p class="cf-sub" style="margin-bottom:14px">“${esc(it.name)}” will be permanently removed from the cloud.</p><div class="cf-row"><button class="cf-btn alt" id="cfDelX">Cancel</button><button class="cf-btn" id="cfDelOk" style="background:var(--expense)">Delete</button></div>`);
    $('cfDelX').onclick = closeModal;
    $('cfDelOk').onclick = async () => { try { await removeItem(it); closeModal(); render(); toast('Deleted'); } catch (e) { toast(e.message); } };
  }

  // ---------- uploads ----------
  let rt = 0;
  function throttledRender() { if (rt) return; rt = setTimeout(() => { rt = 0; render(); }, 200); }
  async function uploadFiles(files, meta) {
    try { await ensureUser(); } catch (e) { toast(e.message); return { ok: 0, failed: files.length, error: e.message }; }
    let ok = 0, failed = 0, lastError = '';
    for (const f of files) {
      const u = { name: f.name, p: 0, done: false, err: '' }; st.uploads.push(u); render();
      try { await uploadOne(f, meta, (p) => { u.p = p; throttledRender(); }); u.done = true; ok++; }
      catch (e) { u.err = e.message; failed++; lastError = e.message; }
      render();
      setTimeout(() => { st.uploads = st.uploads.filter((x) => x !== u); render(); }, u.err ? 8000 : 2500);
    }
    if (ok) toast(ok + ' file' + (ok === 1 ? '' : 's') + ' saved to cloud');
    if (failed && !ok) toast(lastError || 'Upload failed');
    return { ok, failed, error: lastError };
  }

  // ---------- SmartScan bridge ----------
  async function openScanner() {
    let uk; try { uk = await ensureUser(); } catch (e) { toast(e.message); return; }
    let ov = $('cfScanner');
    if (!ov) {
      ov = document.createElement('div'); ov.id = 'cfScanner';
      ov.innerHTML = '<div class="cf-sbar"><span>SmartScan</span><button id="cfScanClose">Done</button></div><iframe id="cfScanFrame" title="SmartScan" allow="camera; clipboard-write; fullscreen"></iframe>';
      document.body.appendChild(ov);
      $('cfScanClose').addEventListener('click', closeScanner);
    }
    const fr = $('cfScanFrame');
    const want = './scanner.html?embed=1&u=' + encodeURIComponent(uk);
    if (!fr.getAttribute('src') || fr.dataset.u !== uk) { fr.dataset.u = uk; fr.setAttribute('src', want); }
    ov.classList.add('open');
  }
  function closeScanner() { const ov = $('cfScanner'); if (ov) ov.classList.remove('open'); if (st.loaded) loadList(); }

  window.addEventListener('message', async (e) => {
    if (e.origin !== location.origin) return;
    const fr = $('cfScanFrame'); if (!fr || e.source !== fr.contentWindow) return;
    const d = e.data || {};
    if (d.type === 'cv:upload' && Array.isArray(d.files)) {
      const files = d.files.map((f) => new File([f.blob], f.name, { type: f.mime || 'application/pdf' }));
      const pagesBy = {}; d.files.forEach((f) => { pagesBy[f.name] = f.pages || null; });
      let res = { ok: 0, failed: files.length };
      for (const f of files) { const r = await uploadFiles([f], { source: 'scan', folder: 'Scans', pages: pagesBy[f.name] }); res.ok += r.ok; }
      res.failed = files.length - res.ok;
      try { fr.contentWindow.postMessage({ type: 'cv:result', id: d.id, ok: res.ok, failed: res.failed }, location.origin); } catch (_) {}
    } else if (d.type === 'cv:close') closeScanner();
  });

  // ---------- public API ----------
  function onShow() { injectStyles(); ensureUser().then(() => { render(); if (!st.loaded && !st.loading) loadList(); }).catch(() => render()); }
  function reset() { closeModal(); closeScanner(); const fr = $('cfScanFrame'); if (fr) { fr.removeAttribute('src'); delete fr.dataset.u; } st.email = ''; st.uk = ''; st.items = []; st.loaded = false; st.urlCache.clear(); render(); }

  window.CloudFiles = { onShow, reset, openScanner, uploadFiles };
  injectStyles();
})();
