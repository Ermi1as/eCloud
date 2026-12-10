/* Cloud Vault Settings — the former SmartScan settings, now a native Cloud Vault screen.
 * Scan stats & backup, default enhancement filter, PDF page size, clear local scans, PIN lock,
 * email support, check for updates, install, storage used, share this app, about. Exposes window.Settings. */
(function () {
  'use strict';
  const { $, esc, ic, toast, sheet, closeSheet, confirmBox, fmtSize } = UI;
  const SUPPORT_EMAIL = 'Jemmyhouse1@gmail.com';
  const FILTERS = [['magic', 'Magic Pro'], ['bw', 'B&W Crisp'], ['enhance', 'Enhance'], ['lighten', 'Lighten'], ['noshadow', 'No Shadow'], ['original', 'Original']];
  const SIZES = [['a4', 'A4'], ['letter', 'Letter']];
  const build = () => ((document.querySelector('meta[name="app-build"]') || {}).content || 'v1');
  const label = (list, k) => (list.find((x) => x[0] === k) || list[0])[1];

  // ----- scan store (shared with the SmartScan screen) -----
  const store = () => (window.Vault && Vault.scanStoreGet ? Vault.scanStoreGet() : { docs: [] });
  async function apply(change) {
    const ok = await Vault.scannerCall(change);          // SmartScan applies it live and saves
    if (ok) return;
    const s = store();                                    // fallback: write the store directly
    if (change.filter) s.defaultFilter = change.filter;
    if (change.pageSize) s.pageSize = change.pageSize;
    if (change.clearAll) s.docs = [];
    Vault.scanStoreSet(s);
  }

  // ----- helpers -----
  const row = (id, icon, text, right, cls, bg) => `<button class="st-row ${cls || ''}" data-r="${id}"><span class="st-ico" ${bg ? `style="background:${bg}"` : ''}>${ic(icon, 18)}</span><span class="st-t">${text}</span><span class="st-r">${right == null ? '' : right}<i>›</i></span></button>`;
  function pick(title, list, cur) {
    return new Promise((resolve) => {
      const sh = sheet(`<h3>${esc(title)}</h3>${list.map(([k, l]) => `<button class="ui-act ${k === cur ? 'st-on' : ''}" data-k="${k}">${ic(k === cur ? 'check' : 'dot', 18)}${esc(l)}</button>`).join('')}`);
      sh.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', () => { closeSheet(); resolve(b.dataset.k); }));
    });
  }

  function exportBackup() {
    const s = store();
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), docs: s.docs || [] })], { type: 'application/json' });
    const u = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = u; a.download = 'smartscan-backup-' + new Date().toISOString().slice(0, 10) + '.json'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 4000); toast('Backup exported');
  }

  async function checkUpdate() {
    toast('Checking for updates…');
    try {
      const r = await fetch('./index.html?check=' + Date.now(), { cache: 'no-store' }); const t = await r.text();
      const m = t.match(/name="app-build"\s+content="([^"]+)"/), latest = m && m[1];
      if (latest && latest !== build()) {
        if (await confirmBox('Update available', 'Version ' + latest + ' is ready. Reload to install it?', 'Reload')) {
          try { const regs = await navigator.serviceWorker.getRegistrations(); regs.forEach((g) => g.update()); const ks = await caches.keys(); await Promise.all(ks.map((k) => caches.delete(k))); } catch (_) {}
          location.reload();
        }
      } else toast('You are on the latest version (' + build() + ')');
    } catch (_) { toast('Could not check — are you online?'); }
  }

  async function shareApp() {
    const url = location.origin + location.pathname.replace(/[^/]*$/, '');
    if (navigator.share) { try { await navigator.share({ title: 'Cloud Vault', text: 'Private cloud storage with a built-in document scanner.', url }); } catch (_) {} return; }
    try { await navigator.clipboard.writeText(url); toast('App link copied'); } catch (_) { toast(url, 6000); }
  }

  // ----- screen -----
  function ensure() {
    let ov = $('stScreen'); if (ov) return ov;
    ov = document.createElement('div'); ov.id = 'stScreen'; ov.className = 'st-screen';
    document.body.appendChild(ov);
    ov.addEventListener('click', onClick);
    return ov;
  }

  function paint() {
    const ov = $('stScreen'); if (!ov) return;
    const s = store(), docs = (s.docs || []).filter((d) => d && !/^tmp_/.test(d.id)), pages = docs.reduce((n, d) => n + ((d.pages || []).length), 0);
    const u = Vault.usage(), lock = window.AppActions ? AppActions.pinOn() : false;
    ov.innerHTML = `
      <div class="st-bar"><button class="vt-sback" data-r="back">${ic('left', 20)}<span>Cloud Vault</span></button><b>Settings</b><span class="st-sp"></span></div>
      <div class="st-body">
        <div class="st-hero"><div><h4>SmartScan Studio</h4><p>Auto Edge Detection, Perspective Crop &amp; OCR</p></div><button class="st-gold" data-r="scan">+ Scan Now</button></div>
        <div class="st-stats">
          <div class="st-stat">${ic('cloud', 22)}<b>${docs.length} Doc${docs.length === 1 ? '' : 's'}</b><span>Local Vault</span></div>
          <div class="st-stat">${ic('copy', 22)}<b>${pages} Page${pages === 1 ? '' : 's'}</b><span>Total Scanned</span></div>
          <button class="st-stat" data-r="backup">${ic('download', 22)}<b>Backup</b><span>Export JSON</span></button>
        </div>
        <div class="st-group">
          ${row('filter', 'wand', 'Default Enhancement Filter', esc(label(FILTERS, s.defaultFilter || 'magic')))}
          ${row('size', 'page', 'PDF Page Size', esc(label(SIZES, s.pageSize || 'a4')))}
          ${row('clear', 'trash', 'Clear All Local Scans', '', 'danger')}
        </div>
        <div class="st-head">Security</div>
        <div class="st-group">${row('pin', 'lock', 'Set up PIN Lock', lock ? 'On' : 'Off')}</div>
        <div class="st-head">Support Team</div>
        <div class="st-group">${row('mail', 'mail', 'Email Support', '')}</div>
        <div class="st-head">App</div>
        <div class="st-group">
          ${row('update', 'install', 'Check for Updates', esc(build()), '', '#064e3b')}
          ${window.AppActions && AppActions.canInstall() ? row('install', 'install', 'Install App', '') : ''}
          ${row('storage', 'cloud', 'Storage Used', fmtSize(u.used) + ' of ' + fmtSize(u.quota))}
          ${row('share', 'share', 'Share this App', '', '', '#1e3a8a')}
        </div>
        <div class="st-head">About</div>
        <div class="st-about"><h4>Cloud Vault</h4><p>Private files in your own cloud, with a fast built-in document scanner. Capture with your camera, crop edges automatically, clean up the page and save it as a PDF.</p>
          <ul><li>Scans are listed in your cloud files automatically</li><li>Auto edge detection, filters and OCR text</li><li>ID cards on one page (front &amp; back)</li><li>PDF tools: merge, sign, compress, protect</li><li>PIN lock to protect your vault</li></ul>
          <div class="st-ver">Version ${esc(build())} · Developed by Jemmy Digital Hub</div></div>
      </div>`;
  }

  async function onClick(e) {
    const b = e.target.closest('[data-r]'); if (!b) return;
    const s = store();
    switch (b.dataset.r) {
      case 'back': close(); break;
      case 'scan': close(); setTimeout(() => Vault.openScanner(), 60); break;
      case 'backup': exportBackup(); break;
      case 'filter': { const k = await pick('Default Enhancement Filter', FILTERS, s.defaultFilter || 'magic'); if (k) { await apply({ filter: k }); paint(); toast('Filter: ' + label(FILTERS, k)); } break; }
      case 'size': { const k = await pick('PDF Page Size', SIZES, s.pageSize || 'a4'); if (k) { await apply({ pageSize: k }); paint(); toast('PDF page size: ' + label(SIZES, k)); } break; }
      case 'clear':
        if (await confirmBox('Clear all local scans?', 'This deletes every SmartScan document stored on this device. Copies already saved to your cloud files stay there. Export a backup first if you need one.', 'Delete all', true)) { await apply({ clearAll: true }); paint(); toast('All local scans cleared'); }
        break;
      case 'pin': AppActions.pinMenu(); break;
      case 'mail': location.href = 'mailto:' + SUPPORT_EMAIL + '?subject=' + encodeURIComponent('Cloud Vault support') + '&body=' + encodeURIComponent('\n\n—\nCloud Vault ' + build() + '\n' + navigator.userAgent); break;
      case 'update': checkUpdate(); break;
      case 'install': AppActions.install(); break;
      case 'storage': toast(fmtSize(Vault.usage().used) + ' of ' + fmtSize(Vault.usage().quota) + ' used in your cloud'); break;
      case 'share': shareApp(); break;
    }
  }

  async function open() {
    try { await Vault.userKey(); } catch (_) { toast('Sign in first'); return; }
    const ov = ensure(); paint();
    if (!ov.classList.contains('open')) Vault.layerOpen('settings', hide);
    ov.classList.add('open'); document.body.classList.add('no-scroll');
  }
  function hide() { const ov = $('stScreen'); if (ov) ov.classList.remove('open'); document.body.classList.remove('no-scroll'); }
  function close() { Vault.layerClose('settings'); }
  function refresh() { const ov = $('stScreen'); if (ov && ov.classList.contains('open')) paint(); }

  window.Settings = { open, close, refresh, hide };
})();
