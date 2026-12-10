/* App shell: boot, session, theme, account menu, PIN lock, install prompt, offline badge, service worker. */
(function () {
  'use strict';
  const { $, esc, ic, toast, sheet, closeSheet, confirmBox, promptBox, sha256Hex } = UI;

  // ---------- PIN lock (per account, local to this device) ----------
  const lockKey = () => 'vault_lock_' + Auth.email();
  const readLock = () => { try { return JSON.parse(localStorage.getItem(lockKey())); } catch (_) { return null; } };
  const hashPin = (pin, salt) => sha256Hex('vault-pin:' + salt + ':' + pin);
  let locked = false, hiddenAt = 0, pinFails = 0, pinUntil = 0;

  function lockNow() {
    if (!readLock() || locked) return;
    locked = true; renderLock();
  }
  function renderLock() {
    let o = $('lockScreen');
    if (!o) { o = document.createElement('div'); o.id = 'lockScreen'; o.className = 'lock'; document.body.appendChild(o); }
    let pin = '';
    const draw = (msg) => {
      o.innerHTML = `<div class="lock-box"><div class="lock-ic">${ic('lock', 30)}</div><h2>Vault locked</h2><p id="lockMsg">${msg || 'Enter your PIN'}</p><div class="lock-dots">${Array.from({ length: (readLock() || {}).len || 6 }, (_, i) => `<i class="${i < pin.length ? 'on' : ''}"></i>`).join('')}</div><div class="lock-pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '', 0, '⌫'].map((k) => `<button data-k="${k}" ${k === '' ? 'disabled style="visibility:hidden"' : ''}>${k}</button>`).join('')}</div><button class="lock-out" id="lockOut">Forgot PIN? Sign out</button></div>`;
      o.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', () => key(b.dataset.k)));
      $('lockOut').addEventListener('click', async () => { if (await confirmBox('Sign out?', 'You will need your email and password to sign back in.', 'Sign out', true)) { unlock(); Auth.signOut(); } });
    };
    const key = async (k) => {
      const left = Math.ceil((pinUntil - Date.now()) / 1000); if (left > 0) { draw('Try again in ' + left + 's'); pin = ''; return; }
      if (k === '⌫') pin = pin.slice(0, -1); else if (pin.length < 6) pin += k;
      draw();
      const cfg = readLock(); if (!cfg) { unlock(); return; }
      if (pin.length >= cfg.len && pin.length >= 4) {
        if ((await hashPin(pin, cfg.salt)) === cfg.hash) { pinFails = 0; unlock(); }
        else if (pin.length >= (cfg.len || 6)) { pinFails++; pin = ''; if (pinFails >= 5) { pinUntil = Date.now() + 30000; pinFails = 0; draw('Too many attempts. Wait 30s.'); } else draw('Wrong PIN'); if (navigator.vibrate) try { navigator.vibrate(120); } catch (_) {} }
      }
    };
    o.classList.add('on'); draw();
  }
  function unlock() { locked = false; const o = $('lockScreen'); if (o) o.classList.remove('on'); }

  async function setPin() {
    const cfg0 = readLock();
    if (cfg0) { const cur = await promptBox('Current PIN', '', '••••', 'Next', { type: 'password', numeric: true, max: 6 }); if (!cur) return; if ((await hashPin(cur, cfg0.salt)) !== cfg0.hash) { toast('Current PIN is incorrect'); return; } }
    const p1 = await promptBox('New PIN (4–6 digits)', '', '••••', 'Next', { type: 'password', numeric: true, max: 6 }); if (!p1) return;
    if (!/^\d{4,6}$/.test(p1)) { toast('PIN must be 4 to 6 digits'); return; }
    const p2 = await promptBox('Confirm PIN', '', '••••', 'Save', { type: 'password', numeric: true, max: 6 }); if (!p2) return;
    if (p1 !== p2) { toast('PINs do not match'); return; }
    const salt = crypto.getRandomValues(new Uint32Array(2)).join('-');
    localStorage.setItem(lockKey(), JSON.stringify({ salt, hash: await hashPin(p1, salt), len: p1.length, auto: (cfg0 && cfg0.auto) || 60 }));
    toast('PIN lock enabled');
  }
  async function removePin() {
    const cfg = readLock(); if (!cfg) return;
    const cur = await promptBox('Enter PIN to remove lock', '', '••••', 'Remove', { type: 'password', numeric: true, max: 6 }); if (!cur) return;
    if ((await hashPin(cur, cfg.salt)) !== cfg.hash) { toast('PIN is incorrect'); return; }
    localStorage.removeItem(lockKey()); toast('PIN lock removed');
  }
  function setAuto(sec) { const cfg = readLock(); if (!cfg) return; cfg.auto = sec; localStorage.setItem(lockKey(), JSON.stringify(cfg)); }

  document.addEventListener('visibilitychange', () => {
    if (!Auth.email()) return;
    if (document.hidden) { hiddenAt = Date.now(); return; }
    const cfg = readLock(); if (cfg && cfg.auto >= 0 && hiddenAt && (Date.now() - hiddenAt) / 1000 >= cfg.auto) lockNow();
    hiddenAt = 0;
  });

  // ---------- change password ----------
  async function changePw() {
    const cur = await promptBox('Current password', '', 'Current password', 'Next', { type: 'password', max: 100 }); if (!cur) return;
    const nw = await promptBox('New password (min 6 characters)', '', 'New password', 'Save', { type: 'password', max: 100 }); if (!nw) return;
    try { await Auth.changePassword(cur, nw); toast('Password changed'); } catch (e) { toast(e.message); }
  }

  // ---------- install prompt ----------
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; });
  window.addEventListener('appinstalled', () => { deferred = null; });

  // ---------- actions used by the Settings screen ----------
  function pinMenu() {
    const lock = readLock();
    if (!lock) { setPin(); return; }
    const a = (k, i, l, c) => `<button class="ui-act ${c || ''}" data-a="${k}">${ic(i, 18)}${l}</button>`;
    const sh = sheet(`<h3>PIN Lock</h3><p class="ui-p">PIN lock is on. The vault asks for your PIN after you have been away for a while.</p>${a('chg', 'key', 'Change PIN')}${a('lock', 'lock', 'Lock now')}${a('off', 'x', 'Turn off PIN lock', 'danger')}`);
    const acts = { chg: () => setPin(), lock: () => { Settings.close(); setTimeout(lockNow, 120); }, off: () => removePin() };
    sh.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => { closeSheet(); Promise.resolve(acts[b.dataset.a]()).then(() => Settings.refresh()); }));
  }
  window.AppActions = {
    pinOn: () => !!readLock(), pinMenu,
    canInstall: () => !!deferred,
    install: async () => { if (deferred) { deferred.prompt(); try { await deferred.userChoice; } catch (_) {} deferred = null; Settings.refresh(); } }
  };

  // ---------- account menu ----------
  function accountMenu() {
    const lock = readLock();
    const a = (k, i, l, c) => `<button class="ui-act ${c || ''}" data-a="${k}">${ic(i, 18)}${l}</button>`;
    const sh = sheet(`<div class="acct"><div class="avatar big">${esc((Auth.name() || '?').charAt(0).toUpperCase())}</div><div><b>${esc(Auth.name())}</b><div class="ui-p" style="margin:0">${esc(Auth.email())}</div></div></div>
      ${a('pin', 'lock', lock ? 'Change PIN' : 'Set PIN lock')}
      ${lock ? a('lockauto', 'clock', 'Auto-lock: ' + (lock.auto < 0 ? 'Never' : lock.auto === 0 ? 'Immediately' : lock.auto >= 60 ? lock.auto / 60 + ' min' : lock.auto + ' s')) + a('locknow', 'lock', 'Lock now') + a('pinoff', 'x', 'Remove PIN lock') : ''}
      ${a('scanset', 'settings', 'Scan settings')}
      ${a('autoscan', 'cloud', 'Auto-save scans to cloud: ' + (Vault.autoScan() ? 'On' : 'Off'))}
      ${a('pw', 'key', 'Change password')}
      ${deferred ? a('install', 'install', 'Install app') : ''}
      ${a('out', 'logout', 'Sign out', 'danger')}`);
    const acts = {
      pin: () => setPin(), pinoff: () => removePin(), locknow: () => lockNow(), pw: () => changePw(),
      scanset: () => Settings.open(),
      autoscan: () => { const on = !Vault.autoScan(); Vault.setAutoScan(on); toast(on ? 'Scans will be saved to your cloud list automatically' : 'Auto-save of scans is off'); },
      lockauto: () => { const opts = [0, 60, 300, 900, -1]; const c = readLock(); setAuto(opts[(opts.indexOf(c.auto) + 1) % opts.length]); setTimeout(accountMenu, 0); },
      install: async () => { if (deferred) { deferred.prompt(); try { await deferred.userChoice; } catch (_) {} deferred = null; } },
      out: async () => { if (await confirmBox('Sign out?', 'Your files stay safe in the cloud.', 'Sign out', true)) Auth.signOut(); }
    };
    sh.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => { closeSheet(); acts[b.dataset.a](); }));
  }

  // ---------- session / screens ----------
  function showApp(email) {
    document.documentElement.classList.add('has-session'); document.body.classList.add('in-app');
    $('auth').style.display = 'none'; $('app').style.display = 'flex';
    const av = $('avatarBtn'); av.textContent = (Auth.name() || email).charAt(0).toUpperCase();
    Vault.onShow();
    if (readLock()) { locked = false; lockNow(); }
    const p = new URLSearchParams(location.search), act = p.get('action');
    if (act) { history.replaceState(null, '', location.pathname); setTimeout(() => { if (locked) return; if (act === 'scan') Vault.openScanner(); else if (act === 'upload') Vault.pickFiles(); }, 400); }
  }
  function showAuth() {
    document.documentElement.classList.remove('has-session'); document.body.classList.remove('in-app');
    unlock(); Vault.reset(); $('app').style.display = 'none'; $('auth').style.display = 'flex';
  }

  function boot() {
    Auth.onSignIn = showApp;
    Auth.onSignOut = showAuth;
    Auth.init(); Vault.mount($('vaultRoot'));
    $('avatarBtn').addEventListener('click', accountMenu);
    $('syncBtn').addEventListener('click', () => Vault.refresh());
    $('lockBtn').addEventListener('click', () => { if (readLock()) lockNow(); else { toast('Set a PIN first'); setPin(); } });
    const net = () => { $('offlineBadge').style.display = navigator.onLine ? 'none' : 'block'; };
    window.addEventListener('online', net); window.addEventListener('offline', net); net();
    if (Auth.email()) Auth.startSession(); else showAuth();
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  document.addEventListener('DOMContentLoaded', boot);
})();
