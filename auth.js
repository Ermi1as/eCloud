/* Authentication — same accounts as the original app (email + password, email-code verification,
 * password reset by email code, cross-device sign-in through Supabase). Passwords are stored only as
 * salted PBKDF2 hashes. Exposes window.Auth. */
(function () {
  'use strict';
  const { $, esc, toast, sha256Hex } = UI;
  const C = window.VAULT_CFG;
  const USERS_KEY = 'galmee_users_db_v5';
  const ACTIVE_KEY = 'galmee_active_user_v5';
  const MIN_PW = 6, MAX_OTP_TRIES = 5, OTP_TTL = 10 * 60 * 1000, RESEND_MS = 30 * 1000;
  const MAX_FAILS = 5;

  let users = {};
  try { users = JSON.parse(localStorage.getItem(USERS_KEY)) || {}; } catch (_) { users = {}; }
  const saveUsers = () => { try { localStorage.setItem(USERS_KEY, JSON.stringify(users)); } catch (_) {} };

  let email = '';
  try { email = (localStorage.getItem(ACTIVE_KEY) || '').trim().toLowerCase(); } catch (_) {}

  const api = { onSignIn: null, onSignOut: null };

  // ---------- crypto ----------
  function randB64(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); let b = ''; a.forEach((x) => { b += String.fromCharCode(x); }); return btoa(b); }
  async function pbkdf(password, saltB64) {
    const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
    const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, km, 256);
    let b = ''; new Uint8Array(bits).forEach((x) => { b += String.fromCharCode(x); }); return btoa(b);
  }
  async function setPassword(profile, password) {
    profile.pwSalt = randB64(16); profile.pwHash = await pbkdf(password, profile.pwSalt); delete profile.password; return profile;
  }
  async function checkPassword(profile, password) {
    if (profile.pwHash && profile.pwSalt) return (await pbkdf(password, profile.pwSalt)) === profile.pwHash;
    if (profile.password) return profile.password === password; // legacy plaintext, upgraded on login
    return null;
  }
  function genOtp() { const a = new Uint32Array(1); crypto.getRandomValues(a); return String(100000 + (a[0] % 900000)); }

  function makeOtp() {
    let s = null;
    return {
      async issue(em) { const code = genOtp(); s = { em, hash: await sha256Hex(em + ':' + code), exp: Date.now() + OTP_TTL, tries: 0, sent: Date.now() }; return code; },
      cooldown() { return s ? Math.max(0, Math.ceil((RESEND_MS - (Date.now() - s.sent)) / 1000)) : 0; },
      async check(em, input) {
        if (!s || s.em !== em) return 'missing';
        if (Date.now() > s.exp) return 'expired';
        if (s.tries >= MAX_OTP_TRIES) return 'locked';
        if ((await sha256Hex(em + ':' + input)) === s.hash) { s = null; return 'ok'; }
        s.tries++; return s.tries >= MAX_OTP_TRIES ? 'locked' : 'bad';
      },
      clear() { s = null; },
      active() { return !!s; }
    };
  }
  const otpSignup = makeOtp(), otpReset = makeOtp();

  // ---------- supabase (accounts table) ----------
  const cloudOn = () => /^https?:\/\//i.test(C.supabase.url || '') && !!C.supabase.anonKey;
  const sbBase = () => C.supabase.url.replace(/\/+$/, '');
  const sbHdr = (extra) => Object.assign({ apikey: C.supabase.anonKey, Authorization: 'Bearer ' + C.supabase.anonKey, 'Content-Type': 'application/json' }, extra || {});
  async function fetchT(url, opts, ms) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms || 12000);
    try { return await fetch(url, Object.assign({}, opts, { signal: ctl.signal })); }
    catch (e) { throw new Error(e && e.name === 'AbortError' ? 'The server took too long to respond.' : 'Cannot reach the server. Check your connection.'); }
    finally { clearTimeout(t); }
  }
  const userUrl = (em) => sbBase() + '/rest/v1/' + encodeURIComponent(C.supabase.usersTable) + '?email=eq.' + encodeURIComponent(em);
  async function cloudGet(em) {
    const r = await fetchT(userUrl(em) + '&select=email,user_profile', { headers: sbHdr() });
    if (!r.ok) throw new Error('Server error (' + r.status + '): ' + (await r.text().catch(() => '')).slice(0, 140));
    const rows = await r.json(); return Array.isArray(rows) && rows.length ? rows[0] : null;
  }
  // Updates only the profile column when the row exists (never touches other data); inserts otherwise.
  async function cloudSaveProfile(em, profile) {
    if (!cloudOn()) return false;
    const existing = await cloudGet(em);
    const now = new Date().toISOString();
    let r;
    if (existing) r = await fetchT(userUrl(em), { method: 'PATCH', headers: sbHdr({ Prefer: 'return=minimal' }), body: JSON.stringify({ user_profile: profile, updated_at: now }) });
    else r = await fetchT(sbBase() + '/rest/v1/' + encodeURIComponent(C.supabase.usersTable), { method: 'POST', headers: sbHdr({ Prefer: 'return=minimal' }), body: JSON.stringify([{ email: em, user_profile: profile, records: [], events: [], settings: {}, updated_at: now }]) });
    if (!r.ok) throw new Error('Could not save account to the server (' + r.status + '): ' + (await r.text().catch(() => '')).slice(0, 140));
    return true;
  }

  // ---------- EmailJS ----------
  async function sendCode(to, name, code) {
    const E = C.emailjs;
    const payload = { service_id: E.serviceId, template_id: E.templateId, user_id: E.publicKey, template_params: { to_email: to, email: to, to_name: name || to.split('@')[0], otp_code: code, code, from_name: C.appName, app_name: C.appName } };
    if (E.privateKey) payload.accessToken = E.privateKey;
    let r;
    try { r = await fetchT('https://api.emailjs.com/api/v1.0/email/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, 20000); }
    catch (e) { throw e; }
    if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error(/template\s*id\s*not\s*found/i.test(t) ? 'Email template not found. Check the EmailJS template ID in config.js.' : (t || 'Failed to send the verification email')); }
  }

  // ---------- sign-in throttle ----------
  const failKey = (em) => 'vault_fail_' + em;
  function throttleLeft(em) { try { const f = JSON.parse(localStorage.getItem(failKey(em))) || {}; return Math.max(0, Math.ceil(((f.until || 0) - Date.now()) / 1000)); } catch (_) { return 0; } }
  function noteFail(em) { try { const f = JSON.parse(localStorage.getItem(failKey(em))) || { n: 0 }; f.n = (f.n || 0) + 1; if (f.n >= MAX_FAILS) { f.until = Date.now() + Math.min(900, 30 * Math.pow(2, f.n - MAX_FAILS)) * 1000; } localStorage.setItem(failKey(em), JSON.stringify(f)); } catch (_) {} }
  function clearFails(em) { try { localStorage.removeItem(failKey(em)); } catch (_) {} }

  // ---------- core actions ----------
  async function signIn(em, pw) {
    const left = throttleLeft(em);
    if (left) throw new Error('Too many attempts. Try again in ' + left + ' seconds.');
    let profile = null, cloudErr = null, cloudRow = false;
    if (cloudOn()) {
      try { const row = await cloudGet(em); if (row && row.user_profile && Object.keys(row.user_profile).length) { profile = row.user_profile; cloudRow = true; } }
      catch (e) { cloudErr = e; }
    }
    const local = users[em];
    if (!profile) profile = local;
    if (!profile) throw new Error(cloudErr ? cloudErr.message : 'No account found for this email. Create an account first.');
    const ok = await checkPassword(profile, pw);
    if (ok === null) throw new Error('This account has no password set. Use "Forgot password" to set one.');
    if (!ok) { noteFail(em); throw new Error('Invalid email or password.'); }
    clearFails(em);
    let upgraded = false;
    if (!profile.pwHash) { await setPassword(profile, pw); upgraded = true; }
    users[em] = profile; saveUsers();
    if (cloudOn() && !cloudErr && (!cloudRow || upgraded)) cloudSaveProfile(em, profile).catch(() => {});
    start(em);
  }

  function start(em) {
    email = em;
    try { localStorage.setItem(ACTIVE_KEY, em); } catch (_) {}
    if (api.onSignIn) api.onSignIn(em);
  }

  function signOut() {
    email = '';
    try { localStorage.removeItem(ACTIVE_KEY); } catch (_) {}
    if (api.onSignOut) api.onSignOut();
  }

  async function changePassword(current, next) {
    if (!email || !users[email]) throw new Error('Not signed in.');
    if (next.length < MIN_PW) throw new Error('Password must be at least ' + MIN_PW + ' characters.');
    const ok = await checkPassword(users[email], current.trim());
    if (!ok) throw new Error('Current password is incorrect.');
    await setPassword(users[email], next.trim()); saveUsers();
    try { await cloudSaveProfile(email, users[email]); } catch (_) { toast('Password changed on this device. It will sync when you are online.'); }
  }

  // ---------- UI wiring ----------
  let signup = false, pending = null, resetEmail = '';
  const cards = ['cardCred', 'cardOtp', 'cardForgot', 'cardReset'];
  const show = (id) => cards.forEach((c) => { const el = $(c); if (el) el.style.display = c === id ? 'block' : 'none'; });
  function setBusy(btn, busy, label) { if (!btn) return; btn.disabled = busy; if (label != null) btn.querySelector('span').textContent = label; }
  const credLabel = () => (signup ? 'Send verification code' : 'Sign in');

  function setMode(isSignup) {
    signup = isSignup;
    $('tabSignin').classList.toggle('active', !signup); $('tabSignup').classList.toggle('active', signup);
    $('fNameWrap').style.display = signup ? 'block' : 'none'; $('fConfirmWrap').style.display = signup ? 'block' : 'none';
    $('forgotRow').style.display = signup ? 'none' : 'flex';
    $('fName').required = signup; $('fConfirm').required = signup;
    $('fPass').autocomplete = signup ? 'new-password' : 'current-password';
    $('credBtn').querySelector('span').textContent = credLabel();
  }

  function cooldownBtn(btn, otp, label) {
    const tick = () => { const s = otp.cooldown(); if (s > 0) { btn.disabled = true; btn.textContent = label + ' (' + s + 's)'; setTimeout(tick, 1000); } else { btn.disabled = false; btn.textContent = label; } };
    tick();
  }

  function wire() {
    $('tabSignin').addEventListener('click', () => setMode(false));
    $('tabSignup').addEventListener('click', () => setMode(true));
    document.querySelectorAll('[data-eye]').forEach((b) => b.addEventListener('click', () => {
      const inp = $(b.dataset.eye); const hide = inp.type === 'password'; inp.type = hide ? 'text' : 'password'; b.innerHTML = UI.ic(hide ? 'eyeOff' : 'eye', 20);
    }));

    $('credForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const em = $('fEmail').value.trim().toLowerCase(), pw = $('fPass').value.trim(), name = $('fName').value.trim();
      const btn = $('credBtn');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) { toast('Enter a valid email address.'); return; }
      if (!signup) {
        setBusy(btn, true, 'Signing in…');
        try { await signIn(em, pw); $('fPass').value = ''; }
        catch (err) { toast(err.message || 'Sign in failed'); }
        finally { setBusy(btn, false, credLabel()); }
        return;
      }
      if (!name) { toast('Please enter your full name.'); return; }
      if (pw.length < MIN_PW) { toast('Password must be at least ' + MIN_PW + ' characters.'); return; }
      if ($('fConfirm').value.trim() !== pw) { toast('Passwords do not match.'); return; }
      setBusy(btn, true, 'Checking…');
      try {
        if (users[em]) throw new Error('This email is already registered. Switch to Sign in.');
        if (cloudOn()) { let row = null; try { row = await cloudGet(em); } catch (_) {} if (row && row.user_profile && Object.keys(row.user_profile).length) throw new Error('This email is already registered. Switch to Sign in.'); }
        pending = { em, name, pw };
        const code = await otpSignup.issue(em);
        btn.querySelector('span').textContent = 'Sending code…';
        await sendCode(em, name, code);
        $('otpMsg').innerHTML = 'We sent a 6-digit code to <strong>' + esc(em) + '</strong>. Check your inbox (and spam) and enter it below.';
        show('cardOtp'); $('otpInput').value = ''; $('otpInput').focus(); cooldownBtn($('otpResend'), otpSignup, 'Resend code');
        toast('Verification code sent');
      } catch (err) { otpSignup.clear(); pending = null; toast(err.message || 'Could not send the code'); }
      finally { setBusy(btn, false, credLabel()); }
    });

    $('otpForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!pending) { toast('Session expired. Start again.'); show('cardCred'); return; }
      const res = await otpSignup.check(pending.em, $('otpInput').value.trim());
      if (res === 'bad') { toast('Incorrect code. Try again.'); return; }
      if (res !== 'ok') { toast(res === 'expired' ? 'Code expired. Tap Resend code.' : res === 'locked' ? 'Too many attempts. Tap Resend code.' : 'Request a new code.'); return; }
      const btn = $('otpBtn'); setBusy(btn, true, 'Creating account…');
      try {
        const profile = await setPassword({ name: pending.name, verified: true, createdAt: new Date().toISOString() }, pending.pw);
        users[pending.em] = profile; saveUsers();
        try { await cloudSaveProfile(pending.em, profile); } catch (_) { toast('Account created on this device. Cloud sync will retry at next sign-in.'); }
        const em = pending.em; pending = null; start(em);
      } finally { setBusy(btn, false, 'Verify & create account'); }
    });
    $('otpResend').addEventListener('click', async () => {
      if (!pending || otpSignup.cooldown()) return;
      try { const code = await otpSignup.issue(pending.em); await sendCode(pending.em, pending.name, code); toast('New code sent'); cooldownBtn($('otpResend'), otpSignup, 'Resend code'); }
      catch (err) { toast(err.message); }
    });
    $('otpBack').addEventListener('click', () => { pending = null; otpSignup.clear(); show('cardCred'); });

    $('openForgot').addEventListener('click', () => { $('forgotEmail').value = $('fEmail').value.trim(); show('cardForgot'); $('forgotEmail').focus(); });
    $('forgotBack').addEventListener('click', () => show('cardCred'));
    $('forgotForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const em = $('forgotEmail').value.trim().toLowerCase(); if (!em) return;
      const btn = $('forgotBtn'); setBusy(btn, true, 'Checking…');
      try {
        let known = !!users[em];
        if (!known && cloudOn()) { try { const row = await cloudGet(em); known = !!(row && row.user_profile && Object.keys(row.user_profile).length); } catch (_) {} }
        if (!known) throw new Error('No account found for this email.');
        resetEmail = em;
        const name = (users[em] && users[em].name) || em.split('@')[0];
        const code = await otpReset.issue(em);
        btn.querySelector('span').textContent = 'Sending code…';
        await sendCode(em, name, code);
        $('resetMsg').innerHTML = 'A 6-digit code was sent to <strong>' + esc(em) + '</strong>. Enter it with your new password.';
        show('cardReset'); ['resetOtp', 'resetNew', 'resetConfirm'].forEach((i) => { $(i).value = ''; }); $('resetOtp').focus(); cooldownBtn($('resetResend'), otpReset, 'Resend code');
      } catch (err) { toast(err.message || 'Could not send the code'); }
      finally { setBusy(btn, false, 'Send code'); }
    });
    $('resetResend').addEventListener('click', async () => {
      if (!resetEmail || otpReset.cooldown()) return;
      try { const code = await otpReset.issue(resetEmail); await sendCode(resetEmail, (users[resetEmail] && users[resetEmail].name) || '', code); toast('New code sent'); cooldownBtn($('resetResend'), otpReset, 'Resend code'); }
      catch (err) { toast(err.message); }
    });
    $('resetBack').addEventListener('click', () => { resetEmail = ''; otpReset.clear(); show('cardCred'); });
    $('resetForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const np = $('resetNew').value.trim(), cp = $('resetConfirm').value.trim();
      if (!resetEmail) { toast('Request a new code.'); return; }
      if (np.length < MIN_PW) { toast('Password must be at least ' + MIN_PW + ' characters.'); return; }
      if (np !== cp) { toast('Passwords do not match.'); return; }
      const res = await otpReset.check(resetEmail, $('resetOtp').value.trim());
      if (res === 'bad') { toast('Incorrect code. Try again.'); return; }
      if (res !== 'ok') { toast(res === 'expired' ? 'Code expired. Tap Resend code.' : res === 'locked' ? 'Too many attempts. Tap Resend code.' : 'Request a new code.'); return; }
      const btn = $('resetBtn'); setBusy(btn, true, 'Saving…');
      try {
        let profile = users[resetEmail];
        if (!profile && cloudOn()) { try { const row = await cloudGet(resetEmail); if (row && row.user_profile) profile = row.user_profile; } catch (_) {} }
        if (!profile) profile = { name: resetEmail.split('@')[0], createdAt: new Date().toISOString() };
        profile.verified = true; await setPassword(profile, np);
        users[resetEmail] = profile; saveUsers(); clearFails(resetEmail);
        try { await cloudSaveProfile(resetEmail, profile); } catch (_) { toast('Saved on this device only. Reconnect and reset again to sync.'); }
        const em = resetEmail; resetEmail = ''; show('cardCred'); setMode(false); $('fEmail').value = em; $('fPass').value = '';
        toast('Password updated. Sign in with your new password.');
      } finally { setBusy(btn, false, 'Save new password'); }
    });
    setMode(false); show('cardCred');
  }

  Object.assign(api, {
    init() { wire(); },
    email: () => email,
    profile: () => (email && users[email]) || null,
    name: () => ((email && users[email] && users[email].name) || (email ? email.split('@')[0] : '')),
    signOut, changePassword,
    startSession() { if (email) start(email); }
  });
  window.Auth = api;
})();
