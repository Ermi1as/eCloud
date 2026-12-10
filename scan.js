/* Quick Scan — built-in document scanner (no external libraries).
 * INPUT : live camera (getUserMedia), camera app (capture input) or gallery images.
 * PROCESS: auto edge/document detection -> draggable corner crop -> perspective correction (homography)
 *          -> filters (Original / Enhanced / Gray / Black & White with shadow removal) -> rotate / reorder.
 * OUTPUT : multi-page PDF (JPEG pages, written by hand) or individual JPG images, uploaded to the vault "Scans" folder.
 * API    : Scan.open()  ·  Scan.processFile(file) -> Promise<HTMLCanvasElement>  ·  Scan.makePdf(canvases | [{width,height,jpeg:Uint8Array}]) -> Promise<Blob>
 */
(function () {
  'use strict';
  const { $, esc, ic, toast, sheet, closeSheet, confirmBox } = UI;
  const MAX_WORK = 2200, OUT_MAX = 2000, MAX_PAGES = 25;
  const FILTERS = [['original', 'Original'], ['enhance', 'Enhanced'], ['gray', 'Gray'], ['bw', 'B&W']];
  const S = { pages: [], cur: -1, mode: 'pages', stream: null, ov: null, camCount: 0 };

  const mk = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
  const ctx2 = (c) => c.getContext('2d', { willReadFrequently: true });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms || 30));

  // ===================== INPUT =====================
  async function fileToCanvas(file) {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (_) {
      bmp = await new Promise((res, rej) => { const im = new Image(); const u = URL.createObjectURL(file); im.onload = () => { res(im); }; im.onerror = () => rej(new Error('Cannot read this image')); im.src = u; });
    }
    const w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
    const k = Math.min(1, MAX_WORK / Math.max(w, h));
    const c = mk(w * k, h * k); ctx2(c).drawImage(bmp, 0, 0, c.width, c.height);
    if (bmp.close) bmp.close();
    return c;
  }

  // ===================== PROCESSING =====================
  function blur3(g, w, h) {
    const o = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; s += g[yy * w + xx]; n++; } }
      o[y * w + x] = s / n;
    }
    return o;
  }
  const fullQuad = (m) => { m = m || 0; return [{ x: m, y: m }, { x: 1 - m, y: m }, { x: 1 - m, y: 1 - m }, { x: m, y: 1 - m }]; };
  const polyArea = (q) => { let a = 0; for (let i = 0; i < 4; i++) { const p = q[i], n = q[(i + 1) % 4]; a += p.x * n.y - n.x * p.y; } return Math.abs(a) / 2; };

  /** Finds the document: Otsu threshold -> largest bright blob -> its four extreme corners. Normalised 0..1, order TL,TR,BR,BL. */
  function detectQuad(src) {
    const w = 260, h = Math.max(8, Math.round(src.height * (w / src.width)));
    const c = mk(w, h); const x0 = ctx2(c); x0.drawImage(src, 0, 0, w, h);
    const d = x0.getImageData(0, 0, w, h).data, n = w * h;
    let g = new Uint8Array(n); for (let i = 0; i < n; i++) g[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
    g = blur3(blur3(g, w, h), w, h);
    const hist = new Float64Array(256); for (let i = 0; i < n; i++) hist[g[i]]++;
    let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sB = 0, wB = 0, mx = -1, thr = 128;
    for (let t = 0; t < 256; t++) { wB += hist[t]; if (!wB) continue; const wF = n - wB; if (!wF) break; sB += t * hist[t]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF); if (v > mx) { mx = v; thr = t; } }
    const mask = new Uint8Array(n); for (let i = 0; i < n; i++) mask[i] = g[i] > thr ? 1 : 0;
    let cs = 0, cc = 0; for (let y = Math.floor(h * 0.3); y < h * 0.7; y++) for (let x = Math.floor(w * 0.3); x < w * 0.7; x++) { cs += mask[y * w + x]; cc++; }
    if (cc && cs / cc < 0.5) for (let i = 0; i < n; i++) mask[i] ^= 1;
    const lab = new Int32Array(n), stack = new Int32Array(n); let best = 0, bestId = 0, id = 0;
    for (let i = 0; i < n; i++) {
      if (!mask[i] || lab[i]) continue; id++; let sp = 0, area = 0; stack[sp++] = i; lab[i] = id;
      while (sp) {
        const p = stack[--sp]; area++; const px = p % w;
        if (px > 0 && mask[p - 1] && !lab[p - 1]) { lab[p - 1] = id; stack[sp++] = p - 1; }
        if (px < w - 1 && mask[p + 1] && !lab[p + 1]) { lab[p + 1] = id; stack[sp++] = p + 1; }
        if (p >= w && mask[p - w] && !lab[p - w]) { lab[p - w] = id; stack[sp++] = p - w; }
        if (p < n - w && mask[p + w] && !lab[p + w]) { lab[p + w] = id; stack[sp++] = p + w; }
      }
      if (area > best) { best = area; bestId = id; }
    }
    if (best / n < 0.12 || best / n > 0.97) return fullQuad(0.04);
    let tl = { v: 1e9 }, br = { v: -1e9 }, tr = { v: -1e9 }, bl = { v: 1e9 };
    for (let i = 0; i < n; i++) {
      if (lab[i] !== bestId) continue; const x = i % w, y = (i / w) | 0, s = x + y, df = x - y;
      if (s < tl.v) tl = { v: s, x, y }; if (s > br.v) br = { v: s, x, y }; if (df > tr.v) tr = { v: df, x, y }; if (df < bl.v) bl = { v: df, x, y };
    }
    const q = [tl, tr, br, bl].map((p) => ({ x: (p.x + 0.5) / w, y: (p.y + 0.5) / h }));
    return polyArea(q) < 0.1 ? fullQuad(0.04) : q;
  }

  /** Solves the 3x3 projective transform mapping the output rectangle onto the source quad. */
  function homography(W, H, q) {
    const dst = [[0, 0], [W, 0], [W, H], [0, H]], A = [], B = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = dst[i], u = q[i].x, v = q[i].y;
      A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]); B.push(u);
      A.push([0, 0, 0, x, y, 1, -x * v, -y * v]); B.push(v);
    }
    const n = 8; for (let i = 0; i < n; i++) A[i].push(B[i]);
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]]; const pv = A[c][c] || 1e-9;
      for (let k = c; k <= n; k++) A[c][k] /= pv;
      for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c]; if (f) for (let k = c; k <= n; k++) A[r][k] -= f * A[c][k]; }
    }
    return A.map((r) => r[n]);
  }

  /** Perspective-corrects the quad (pixel coords) out of src into a flat, upright canvas. */
  function warp(src, q) {
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    let W = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), H = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    const k = Math.min(1, OUT_MAX / Math.max(W, H, 1)); W = Math.max(16, Math.round(W * k)); H = Math.max(16, Math.round(H * k));
    const m = homography(W, H, q), sw = src.width, sh = src.height;
    const sd = ctx2(src).getImageData(0, 0, sw, sh).data, out = mk(W, H), octx = ctx2(out), oi = octx.createImageData(W, H), od = oi.data;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const den = m[6] * x + m[7] * y + 1, u = (m[0] * x + m[1] * y + m[2]) / den, v = (m[3] * x + m[4] * y + m[5]) / den;
      const o = (y * W + x) * 4;
      if (u < 0 || v < 0 || u > sw - 1 || v > sh - 1) { od[o] = od[o + 1] = od[o + 2] = 255; od[o + 3] = 255; continue; }
      const x0 = u | 0, y0 = v | 0, x1 = Math.min(x0 + 1, sw - 1), y1 = Math.min(y0 + 1, sh - 1), fx = u - x0, fy = v - y0;
      const a = (y0 * sw + x0) * 4, b = (y0 * sw + x1) * 4, c = (y1 * sw + x0) * 4, d = (y1 * sw + x1) * 4;
      for (let ch = 0; ch < 3; ch++) od[o + ch] = (sd[a + ch] * (1 - fx) + sd[b + ch] * fx) * (1 - fy) + (sd[c + ch] * (1 - fx) + sd[d + ch] * fx) * fy;
      od[o + 3] = 255;
    }
    octx.putImageData(oi, 0, 0); return out;
  }

  /** Estimates the paper/illumination level per pixel (block maxima, smoothed) so shadows and tint can be divided out. */
  function background(img) {
    const { width: w, height: h, data: d } = img, bs = Math.max(8, Math.round(Math.max(w, h) / 60)), gw = Math.ceil(w / bs), gh = Math.ceil(h / bs);
    let g = new Float32Array(gw * gh);
    for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
      let mxv = 0; const ye = Math.min(h, (by + 1) * bs), xe = Math.min(w, (bx + 1) * bs);
      for (let y = by * bs; y < ye; y += 2) for (let x = bx * bs; x < xe; x += 2) { const i = (y * w + x) * 4, l = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000; if (l > mxv) mxv = l; }
      g[by * gw + bx] = mxv;
    }
    for (let pass = 0; pass < 2; pass++) { const o = new Float32Array(g.length); for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let s = 0, c = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || xx < 0 || yy >= gh || xx >= gw) continue; s += g[yy * gw + xx]; c++; } o[y * gw + x] = s / c; } g = o; }
    return (x, y) => {
      const fx = Math.min(gw - 1, Math.max(0, x / bs - 0.5)), fy = Math.min(gh - 1, Math.max(0, y / bs - 0.5)), x0 = fx | 0, y0 = fy | 0, x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1), ax = fx - x0, ay = fy - y0;
      return (g[y0 * gw + x0] * (1 - ax) + g[y0 * gw + x1] * ax) * (1 - ay) + (g[y1 * gw + x0] * (1 - ax) + g[y1 * gw + x1] * ax) * ay;
    };
  }

  function applyFilter(srcCanvas, f) {
    const c = mk(srcCanvas.width, srcCanvas.height), x = ctx2(c); x.drawImage(srcCanvas, 0, 0);
    if (f === 'original') return c;
    const img = x.getImageData(0, 0, c.width, c.height), d = img.data, w = c.width, h = c.height, bg = background(img);
    for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) {
      const i = (y * w + xx) * 4, b = Math.max(bg(xx, y), 40), k = 255 / b;
      let r = Math.min(255, d[i] * k), g = Math.min(255, d[i + 1] * k), bl = Math.min(255, d[i + 2] * k);
      if (f === 'bw') { const l = (r * 299 + g * 587 + bl * 114) / 1000; r = g = bl = l < 255 * 0.84 ? 0 : 255; }
      else {
        // contrast stretch: paper -> white, ink -> darker
        r = Math.max(0, Math.min(255, (r - 28) * 1.24)); g = Math.max(0, Math.min(255, (g - 28) * 1.24)); bl = Math.max(0, Math.min(255, (bl - 28) * 1.24));
        if (f === 'gray') { const l = (r * 299 + g * 587 + bl * 114) / 1000; r = g = bl = l; }
      }
      d[i] = r; d[i + 1] = g; d[i + 2] = bl;
    }
    x.putImageData(img, 0, 0); return c;
  }

  function rotate(c, deg) {
    deg = ((deg % 360) + 360) % 360; if (!deg) return c;
    const sw = deg === 90 || deg === 270, o = mk(sw ? c.height : c.width, sw ? c.width : c.height), x = o.getContext('2d');
    x.translate(o.width / 2, o.height / 2); x.rotate(deg * Math.PI / 180); x.drawImage(c, -c.width / 2, -c.height / 2); return o;
  }

  function pageBuild(p, redoWarp) {
    if (redoWarp || !p.base) p.base = warp(p.src, p.quad.map((q) => ({ x: q.x * (p.src.width - 1), y: q.y * (p.src.height - 1) })));
    p.out = rotate(applyFilter(p.base, p.filter), p.rot);
    const k = Math.min(1, 240 / Math.max(p.out.width, p.out.height)), t = mk(p.out.width * k, p.out.height * k); t.getContext('2d').drawImage(p.out, 0, 0, t.width, t.height);
    p.thumb = t.toDataURL('image/jpeg', 0.6); p.dirty = false;
  }

  // ===================== OUTPUT =====================
  const toJpeg = (c, q) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Image export failed'))), 'image/jpeg', q || 0.88));

  /** Writes a PDF by hand: one full-page JPEG per canvas (DCTDecode). */
  async function makePdf(canvases) {
    const enc = new TextEncoder(), parts = [], offs = [];
    let pos = 0; const push = (u) => { parts.push(u); pos += u.length; }; const s = (t) => enc.encode(t);
    push(s('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n'));
    const N = canvases.length, ids = canvases.map((_, i) => 3 + i * 3);
    const obj = (id, body) => { offs[id] = pos; push(s(id + ' 0 obj\n')); body.forEach(push); push(s('\nendobj\n')); };
    obj(1, [s('<< /Type /Catalog /Pages 2 0 R >>')]);
    obj(2, [s('<< /Type /Pages /Count ' + N + ' /Kids [' + ids.map((i) => i + ' 0 R').join(' ') + '] >>')]);
    for (let i = 0; i < N; i++) {
      const c = canvases[i], bytes = c.jpeg || new Uint8Array(await (await toJpeg(c, 0.88)).arrayBuffer());
      const sc = 842 / Math.max(c.width, c.height), pw = +(c.width * sc).toFixed(2), ph = +(c.height * sc).toFixed(2), pid = ids[i], cid = pid + 1, iid = pid + 2;
      const content = 'q ' + pw + ' 0 0 ' + ph + ' 0 0 cm /Im0 Do Q';
      obj(pid, [s('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pw + ' ' + ph + '] /Resources << /XObject << /Im0 ' + iid + ' 0 R >> >> /Contents ' + cid + ' 0 R >>')]);
      obj(cid, [s('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream')]);
      obj(iid, [s('<< /Type /XObject /Subtype /Image /Width ' + c.width + ' /Height ' + c.height + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + bytes.length + ' >>\nstream\n'), bytes, s('\nendstream')]);
    }
    const total = 3 + N * 3, xref = pos; let x = 'xref\n0 ' + total + '\n0000000000 65535 f \n';
    for (let i = 1; i < total; i++) x += String(offs[i]).padStart(10, '0') + ' 00000 n \n';
    push(s(x + 'trailer\n<< /Size ' + total + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF'));
    return new Blob(parts, { type: 'application/pdf' });
  }

  // ===================== UI =====================
  const stamp = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + '.' + p(d.getMinutes()); };
  const busy = async (msg) => { const b = $('scBusy'); if (b) { b.textContent = msg || 'Processing…'; b.classList.add('on'); } await wait(30); };
  const unbusy = () => { const b = $('scBusy'); if (b) b.classList.remove('on'); };

  function build() {
    if (S.ov) return;
    const ov = document.createElement('div'); ov.id = 'scOv'; ov.className = 'sc';
    ov.innerHTML = `<div class="sc-bar"><button data-s="back" id="scBack"></button><b id="scTitle">Scan</b><button class="sc-save" data-s="save" id="scSave">Save</button></div>
      <div class="sc-body" id="scBody"></div><div class="sc-foot" id="scFoot"></div><div class="sc-busy" id="scBusy"></div>
      <input type="file" id="scFile" accept="image/*" multiple hidden><input type="file" id="scCam" accept="image/*" capture="environment" hidden>`;
    document.body.appendChild(ov); S.ov = ov;
    ov.addEventListener('click', onClick);
    $('scFile').addEventListener('change', (e) => { const f = Array.from(e.target.files || []); e.target.value = ''; addFiles(f); });
    $('scCam').addEventListener('change', (e) => { const f = Array.from(e.target.files || []); e.target.value = ''; addFiles(f); });
    window.addEventListener('resize', () => { if (S.mode === 'crop') cropLayout(); });
  }

  async function addCanvas(src) {
    if (S.pages.length >= MAX_PAGES) { toast('Maximum ' + MAX_PAGES + ' pages per scan'); return null; }
    const p = { id: Math.random().toString(36).slice(2), src, quad: detectQuad(src), filter: 'enhance', rot: 0, base: null, out: null, thumb: '' };
    pageBuild(p, true); S.pages.push(p); return p;
  }
  async function addFiles(files) {
    if (!files.length) return;
    let last = null;
    for (let i = 0; i < files.length; i++) {
      await busy('Processing page ' + (i + 1) + ' of ' + files.length + '…');
      try { last = (await addCanvas(await fileToCanvas(files[i]))) || last; } catch (e) { toast(e.message); }
    }
    unbusy(); if (last) { S.cur = S.pages.indexOf(last); }
    go('pages');
  }

  function go(mode) {
    S.mode = mode; if (mode !== 'camera') camStop();
    const body = $('scBody'), foot = $('scFoot'), title = $('scTitle'); foot.className = 'sc-foot' + (mode === 'filter' ? ' col' : '');
    $('scBack').innerHTML = ic(mode === 'pages' ? 'x' : 'left', 22);
    $('scSave').style.display = mode === 'pages' && S.pages.length ? '' : 'none';
    const p = S.pages[S.cur];
    if (mode === 'pages') {
      title.textContent = S.pages.length ? S.pages.length + ' page' + (S.pages.length === 1 ? '' : 's') : 'Scan document';
      body.innerHTML = S.pages.length ? '<div class="sc-grid">' + S.pages.map((q, i) => `<button class="sc-th" data-s="edit" data-i="${i}"><img alt="" src="${q.thumb}"><span>${i + 1}</span></button>`).join('') + '</div>' : `<div class="sc-empty">${ic('scan', 46)}<p>Take a photo of a document or choose images.<br>Edges are detected automatically.</p></div>`;
      foot.innerHTML = `<button data-s="cam">${ic('camera', 22)}<span>Camera</span></button><button data-s="snap">${ic('scan', 22)}<span>Photo app</span></button><button data-s="gallery">${ic('upload', 22)}<span>Gallery</span></button>`;
    } else if (mode === 'camera') {
      title.textContent = 'Camera' + (S.camCount ? ' · ' + S.camCount : '');
      body.innerHTML = '<video id="scVideo" playsinline muted autoplay></video><div class="sc-guide"></div>';
      foot.innerHTML = `<button data-s="camdone"><span>Done</span></button><button class="sc-shutter" data-s="shutter" aria-label="Capture"></button><button data-s="camflip">${ic('refresh', 22)}<span>Flip</span></button>`;
      camStart();
    } else if (mode === 'crop') {
      title.textContent = 'Crop · page ' + (S.cur + 1);
      body.innerHTML = '<div class="sc-stage" id="scStage"><canvas id="scImg"></canvas><svg id="scSvg"></svg></div>';
      foot.innerHTML = `<button data-s="auto">${ic('scan', 22)}<span>Auto</span></button><button data-s="full">${ic('grid', 22)}<span>Full page</span></button><button class="sc-primary" data-s="apply">${ic('check', 22)}<span>Apply</span></button>`;
      cropInit(p);
    } else if (mode === 'filter') {
      title.textContent = 'Page ' + (S.cur + 1) + ' of ' + S.pages.length;
      body.innerHTML = '<div class="sc-prev"><canvas id="scOut"></canvas></div>';
      foot.innerHTML = `<div class="sc-chips">${FILTERS.map(([k, l]) => `<button class="${p.filter === k ? 'on' : ''}" data-s="filter" data-f="${k}">${l}</button>`).join('')}</div><div class="sc-tools"><button data-s="rotl">${ic('restore', 20)}</button><button data-s="rotr" style="transform:scaleX(-1)">${ic('restore', 20)}</button><button data-s="crop">${ic('edit', 20)}<span>Crop</span></button><button data-s="mvl" ${S.cur === 0 ? 'disabled' : ''}>${ic('left', 20)}</button><button data-s="mvr" ${S.cur === S.pages.length - 1 ? 'disabled' : ''}>${ic('right', 20)}</button><button data-s="del" class="danger">${ic('trash', 20)}</button><button class="sc-primary" data-s="done">${ic('check', 20)}<span>Done</span></button></div>`;
      showOut(p);
    }
  }

  function showOut(p) { const c = $('scOut'); if (!c || !p.out) return; c.width = p.out.width; c.height = p.out.height; c.getContext('2d').drawImage(p.out, 0, 0); }

  // ----- camera -----
  async function camStart() {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no camera api');
      S.facing = S.facing || 'environment';
      S.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: S.facing }, width: { ideal: 2560 }, height: { ideal: 1440 } }, audio: false });
      const v = $('scVideo'); if (!v) { camStop(); return; } v.srcObject = S.stream; await v.play().catch(() => {});
    } catch (_) { toast('Camera not available — pick a photo instead'); go('pages'); $('scCam').click(); }
  }
  function camStop() { if (S.stream) { S.stream.getTracks().forEach((t) => t.stop()); S.stream = null; } }
  async function shutter() {
    const v = $('scVideo'); if (!v || !v.videoWidth) return;
    const k = Math.min(1, MAX_WORK / Math.max(v.videoWidth, v.videoHeight)), c = mk(v.videoWidth * k, v.videoHeight * k); ctx2(c).drawImage(v, 0, 0, c.width, c.height);
    const f = $('scBody'); f.classList.add('flash'); setTimeout(() => f.classList.remove('flash'), 120);
    await busy('Detecting page…'); const p = await addCanvas(c); unbusy();
    if (p) { S.cur = S.pages.length - 1; S.camCount++; $('scTitle').textContent = 'Camera · ' + S.camCount; if (navigator.vibrate) try { navigator.vibrate(20); } catch (_) {} }
  }

  // ----- crop editor -----
  const CR = { drag: -1 };
  function cropInit(p) {
    const c = $('scImg'); c.width = p.src.width; c.height = p.src.height; c.getContext('2d').drawImage(p.src, 0, 0);
    const svg = $('scSvg'); svg.setAttribute('viewBox', '0 0 1000 1000'); svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML = '<polygon id="scPoly" class="sc-poly"/>' + [0, 1, 2, 3].map((i) => `<circle class="sc-h" id="scH${i}" r="22"/>`).join('');
    svg.onpointerdown = (e) => {
      const r = svg.getBoundingClientRect(); const px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height; let bi = -1, bd = 1e9;
      p.quad.forEach((q, i) => { const dd = Math.hypot((q.x - px) * r.width, (q.y - py) * r.height); if (dd < bd) { bd = dd; bi = i; } });
      if (bd < 70) { CR.drag = bi; svg.setPointerCapture(e.pointerId); cropMove(e); e.preventDefault(); }
    };
    svg.onpointermove = (e) => { if (CR.drag >= 0) cropMove(e); };
    svg.onpointerup = svg.onpointercancel = () => { CR.drag = -1; };
    cropLayout();
  }
  function cropMove(e) {
    const p = S.pages[S.cur], r = $('scSvg').getBoundingClientRect();
    p.quad[CR.drag] = { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; p.dirty = true; cropDraw();
  }
  function cropLayout() {
    const p = S.pages[S.cur], host = $('scBody'), st = $('scStage'); if (!p || !st) return;
    const k = Math.min((host.clientWidth - 28) / p.src.width, (host.clientHeight - 28) / p.src.height);
    st.style.width = Math.round(p.src.width * k) + 'px'; st.style.height = Math.round(p.src.height * k) + 'px'; cropDraw();
  }
  function cropDraw() {
    const p = S.pages[S.cur], st = $('scStage'); if (!p || !st) return;
    const W = st.clientWidth || 1, H = st.clientHeight || 1, svg = $('scSvg'); svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    $('scPoly').setAttribute('points', p.quad.map((q) => q.x * W + ',' + q.y * H).join(' '));
    p.quad.forEach((q, i) => { const h = $('scH' + i); h.setAttribute('cx', q.x * W); h.setAttribute('cy', q.y * H); });
  }

  // ----- actions -----
  async function onClick(e) {
    const b = e.target.closest('[data-s]'); if (!b) return; const a = b.dataset.s, p = S.pages[S.cur];
    switch (a) {
      case 'back': if (S.mode === 'pages') close(true); else if (S.mode === 'crop' || S.mode === 'filter') go('pages'); else go('pages'); break;
      case 'cam': S.camCount = 0; go('camera'); break;
      case 'camdone': go('pages'); break;
      case 'camflip': S.facing = S.facing === 'user' ? 'environment' : 'user'; camStop(); camStart(); break;
      case 'shutter': shutter(); break;
      case 'snap': $('scCam').click(); break;
      case 'gallery': $('scFile').click(); break;
      case 'edit': S.cur = Number(b.dataset.i); go('filter'); break;
      case 'filter': p.filter = b.dataset.f; await busy('Applying…'); pageBuild(p, false); unbusy(); go('filter'); break;
      case 'rotl': case 'rotr': p.rot = (p.rot + (a === 'rotr' ? 90 : 270)) % 360; pageBuild(p, false); showOut(p); break;
      case 'crop': go('crop'); break;
      case 'auto': p.quad = detectQuad(p.src); cropDraw(); break;
      case 'full': p.quad = fullQuad(0); cropDraw(); break;
      case 'apply': await busy('Straightening…'); try { pageBuild(p, true); } catch (err) { toast('Could not process this crop'); } unbusy(); go('filter'); break;
      case 'mvl': case 'mvr': { const j = S.cur + (a === 'mvl' ? -1 : 1); if (j >= 0 && j < S.pages.length) { [S.pages[S.cur], S.pages[j]] = [S.pages[j], S.pages[S.cur]]; S.cur = j; go('filter'); } break; }
      case 'del': if (await confirmBox('Delete this page?', 'It will be removed from the scan.', 'Delete', true)) { S.pages.splice(S.cur, 1); S.cur = Math.min(S.cur, S.pages.length - 1); go('pages'); } break;
      case 'done': go('pages'); break;
      case 'save': saveSheet(); break;
    }
  }

  function saveSheet() {
    if (!S.pages.length) return;
    let fmt = 'pdf';
    const sh = sheet(`<h3>Save scan to vault</h3><input class="ui-input" id="scName" value="${esc('Scan ' + stamp())}" maxlength="80"><div class="vt-ttl"><button class="vt-chip on" data-fmt="pdf">PDF (${S.pages.length} page${S.pages.length === 1 ? '' : 's'})</button><button class="vt-chip" data-fmt="jpg">JPG image${S.pages.length === 1 ? '' : 's'}</button></div><div class="ui-row"><button class="ui-btn alt" data-x="0">Cancel</button><button class="ui-btn" data-x="1">Save</button></div>`);
    sh.querySelectorAll('[data-fmt]').forEach((b) => b.addEventListener('click', () => { fmt = b.dataset.fmt; sh.querySelectorAll('[data-fmt]').forEach((x) => x.classList.toggle('on', x === b)); }));
    sh.querySelector('[data-x="0"]').onclick = closeSheet;
    sh.querySelector('[data-x="1"]').onclick = async () => {
      const name = (sh.querySelector('#scName').value.trim() || 'Scan').replace(/[\\/:*?"<>|]+/g, '-'); closeSheet();
      await busy('Building ' + (fmt === 'pdf' ? 'PDF' : 'images') + '…');
      try {
        const n = S.pages.length; let files = [], meta;
        if (fmt === 'pdf') { const blob = await makePdf(S.pages.map((p) => p.out)); files = [new File([blob], name + '.pdf', { type: 'application/pdf' })]; meta = { source: 'scan', folder: 'Scans', pages: n }; }
        else { for (let i = 0; i < n; i++) files.push(new File([await toJpeg(S.pages[i].out, 0.9)], name + (n > 1 ? ' ' + (i + 1) : '') + '.jpg', { type: 'image/jpeg' })); meta = { source: 'scan', folder: 'Scans', pages: null }; }
        unbusy(); close(false); Vault.uploadFiles(files, meta);
      } catch (err) { unbusy(); toast(err.message || 'Could not build the file'); }
    };
    setTimeout(() => { const i = sh.querySelector('#scName'); if (i) { i.focus(); i.select(); } }, 60);
  }

  async function close(ask) {
    if (ask && S.pages.length && !(await confirmBox('Discard scan?', 'The ' + S.pages.length + ' scanned page' + (S.pages.length === 1 ? '' : 's') + ' have not been saved.', 'Discard', true))) return;
    camStop(); S.pages = []; S.cur = -1; if (S.ov) S.ov.classList.remove('open'); document.body.classList.remove('no-scroll');
  }

  function open(opts) {
    if (!window.Auth || !Auth.email()) { toast('Sign in first'); return; }
    build(); S.pages = []; S.cur = -1; S.camCount = 0; S.ov.classList.add('open'); document.body.classList.add('no-scroll'); go('pages');
    if (opts && opts.camera) { S.camCount = 0; go('camera'); }
  }

  window.Scan = {
    open, makePdf,
    /** Single-call pipeline: image file -> detected, straightened, enhanced canvas. */
    async processFile(file, filter) { const src = await fileToCanvas(file), p = { src, quad: detectQuad(src), filter: filter || 'enhance', rot: 0 }; pageBuild(p, true); return p.out; },
    detectQuad, warp, applyFilter
  };
})();
