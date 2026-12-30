/*
 * Full-screen crop + rotate for bill / voucher photos.
 * OM.crop(file) → Promise<{ blob, mime, w, h } | null>   (null = user cancelled)
 * OM.photo.decode(file, max) → Promise<canvas>   upright, small, memory-safe; rejects with a readable message
 * OM.photo.toJpeg(canvas, quality) → Promise<Blob>
 * Output is a JPEG no larger than 1600 px on its long side (~150–400 KB), ready to upload.
 */
(function (root) {
  'use strict';
  var OUT_MAX = 1600;      // longest side of the uploaded photo
  var WORK_MAX = 2000;     // longest side kept in memory while editing (protects older phones)
  var HANDLE = 28;         // touch area of a corner, px
  var STEP_MS = 25000;     // no single step may hang longer than this

  // ───────────── reading a photo without filling the phone's memory ─────────────
  // A 108 MP photo is 430 MB once decoded. So the size and rotation are read from the file header first, and the
  // browser is asked for a small copy only. The original is never kept.

  function photoErr(message) { var e = new Error(message); e.unreadable = true; return e; }

  /** Settles within STEP_MS. A result that arrives too late goes to `drop`. */
  function limit(p, drop) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () {
        t = null;
        var e = photoErr('The photo took too long to open. Try again, or use the Camera button.');
        e.timeout = true;
        reject(e);
      }, STEP_MS);
      p.then(function (v) { if (t === null) { if (drop) drop(v); return; } clearTimeout(t); resolve(v); },
        function (e) { if (t !== null) { clearTimeout(t); reject(e); } });
    });
  }

  function readBytes(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(new DataView(r.result)); };
      r.onerror = function () { reject(photoErr('The photo could not be read from the phone. Pick it again.')); };
      r.readAsArrayBuffer(blob);
    });
  }

  /** EXIF orientation (1–8) from the APP1 data starting at `at`. */
  function exifTurn(v, at, end) {
    var tiff = at + 6, le = v.getUint16(tiff) === 0x4949;
    var dir = tiff + v.getUint32(tiff + 4, le), n = v.getUint16(dir, le);
    for (var i = 0; i < n; i++) {
      var e = dir + 2 + i * 12;
      if (e + 12 > end) break;
      if (v.getUint16(e, le) === 0x0112) { var o = v.getUint16(e + 8, le); return o >= 1 && o <= 8 ? o : 1; }
    }
    return 1;
  }

  /** {kind, w, h, turn, exif:[from,to]} from the first bytes. w/h are as stored in the file (before EXIF rotation). */
  function sniff(v) {
    var L = v.byteLength, r = { kind: '', w: 0, h: 0, turn: 1, exif: [] };
    if (L > 24 && v.getUint32(0) === 0x89504E47) { r.kind = 'png'; r.w = v.getUint32(16); r.h = v.getUint32(20); return r; }
    if (L > 12 && v.getUint32(4) === 0x66747970) { r.kind = 'heic'; return r; }          // "ftyp" box: HEIC / HEIF / AVIF
    if (L < 4 || v.getUint16(0) !== 0xFFD8) return r;
    r.kind = 'jpeg';
    var p = 2;
    while (p + 4 <= L) {
      if (v.getUint8(p) !== 0xFF) break;
      var m = v.getUint8(p + 1);
      if (m === 0xFF) { p++; continue; }
      var len = v.getUint16(p + 2);
      if (m === 0xE1 && p + 10 <= L && v.getUint32(p + 4) === 0x45786966) {              // "Exif"
        try { r.turn = exifTurn(v, p + 4, Math.min(L, p + 2 + len)); } catch (e) { r.turn = 1; }
        r.exif.push([p, p + 2 + len]);
      }
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
        if (p + 9 <= L) { r.h = v.getUint16(p + 5); r.w = v.getUint16(p + 7); }
        break;
      }
      if (m === 0xDA) break;
      p += 2 + len;
    }
    return r;
  }

  function freeCanvas(c) { if (c) c.width = c.height = 0; }

  function newCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
    var g = c.getContext('2d');
    if (!g) throw new Error('This phone is out of memory. Close other apps and try again.');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    return c;
  }

  /** Draws src (iw × ih as stored) upright on a canvas no bigger than max, following EXIF orientation `turn`. */
  function upright(src, iw, ih, turn, max) {
    var s = Math.min(1, max / Math.max(iw, ih)), w = Math.round(iw * s), h = Math.round(ih * s);
    var c = turn >= 5 ? newCanvas(h, w) : newCanvas(w, h), g = c.getContext('2d');
    var T = { 2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h], 5: [0, 1, 1, 0, 0, 0],
      6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w] }[turn];
    if (T) g.setTransform(T[0], T[1], T[2], T[3], T[4], T[5]);
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, w, h);
    return c;
  }

  /** Chrome/Android: the JPEG is decoded straight to 1/8…8/8 size, so the full picture never exists in memory. */
  function viaDecoder(blob, info, max) {
    var long = Math.max(info.w, info.h), n = Math.ceil(8 * max / long);
    if (typeof ImageDecoder === 'undefined' || info.kind !== 'jpeg' || !long || n >= 8) return Promise.reject(new Error('skip'));
    var dec = null;
    return limit(blob.arrayBuffer().then(function (buf) {
      dec = new ImageDecoder({ data: buf, type: 'image/jpeg', desiredWidth: Math.ceil(info.w * n / 8), desiredHeight: Math.ceil(info.h * n / 8) });
      return dec.decode({ completeFramesOnly: true });
    }), function (r) { r.image.close(); }).then(function (r) {
      try { return upright(r.image, info.w, info.h, info.turn, max); } finally { r.image.close(); dec.close(); }
    }, function (e) { if (dec) try { dec.close(); } catch (x) { /* already closed */ } throw e; });
  }

  function viaBitmap(blob, info, max) {
    if (typeof createImageBitmap === 'undefined') return Promise.reject(new Error('skip'));
    var o = { imageOrientation: 'from-image' }, s = info.w ? Math.min(1, max / Math.max(info.w, info.h)) : 1;
    if (!info.w) return Promise.reject(new Error('skip'));       // size unknown: <img> can shrink it, a bitmap can't
    if (s < 1) { o.resizeWidth = Math.round(info.w * s); o.resizeHeight = Math.round(info.h * s); o.resizeQuality = 'high'; }
    return limit(createImageBitmap(blob, o), function (b) { b.close(); }).then(function (b) {
      try { return upright(b, b.width, b.height, info.turn, max); } finally { b.close(); }
    });
  }

  function viaImg(blob, info, max) {
    var url = URL.createObjectURL(blob), img = new Image();
    function free() { img.onload = img.onerror = null; img.src = ''; URL.revokeObjectURL(url); }
    return limit(new Promise(function (resolve, reject) {
      img.onload = function () { if (img.naturalWidth) resolve(); else reject(new Error('empty')); };
      img.onerror = function () { reject(new Error('unreadable')); };
      img.src = url;
    })).then(function () {
      try { return upright(img, img.naturalWidth, img.naturalHeight, info.turn, max); } finally { free(); }
    }, function (e) { free(); throw e; });
  }

  /** Photo file → upright canvas no bigger than max. Always settles; the caller frees the canvas. */
  function decode(file, max) {
    return limit(readBytes(file.slice(0, 1024 * 1024))).then(function (v) {
      var info = sniff(v), blob = file;
      if (!v.byteLength) throw photoErr('This photo is empty. Pick it again.');
      if (info.exif.length) {
        // Cut the EXIF block out and turn the picture ourselves: browsers disagree about who rotates, and twice is wrong.
        var parts = [], at = 0;
        info.exif.forEach(function (x) { parts.push(file.slice(at, x[0])); at = x[1]; });
        parts.push(file.slice(at));
        blob = new Blob(parts, { type: 'image/jpeg' });
      }
      function next(step) { return function (e) { if (e && e.timeout) throw e; return step(blob, info, max); }; }
      return viaDecoder(blob, info, max).catch(next(viaBitmap)).catch(next(viaImg)).catch(function (e) {
        if (e && e.unreadable) throw e;
        if (info.kind === 'heic') throw photoErr('This photo is in HEIC format, which this phone\'s browser cannot open. Use the 📷 Camera button, or a screenshot of the photo.');
        throw photoErr('This file is not a photo the phone can read. Take it again or pick another one.');
      });
    });
  }

  /** Canvas → JPEG blob; frees the canvas. Always settles. */
  function toJpeg(c, q) {
    return limit(new Promise(function (resolve, reject) {
      c.toBlob(function (b) { if (b) resolve(b); else reject(new Error('Could not process the photo. Try again.')); }, 'image/jpeg', q);
    })).then(function (b) { freeCanvas(c); return b; }, function (e) { freeCanvas(c); throw e; });
  }

  /** A quarter turn made from the small working copy; the old copy is freed. */
  function quarterTurn(c) {
    var t = newCanvas(c.height, c.width), g = t.getContext('2d');
    g.setTransform(0, 1, -1, 0, c.height, 0);
    g.drawImage(c, 0, 0);
    freeCanvas(c);
    return t;
  }

  function crop(file) {
    var from = location.hash;
    return decode(file, WORK_MAX).then(function (src) {
      if (location.hash !== from) { freeCanvas(src); return null; }      // the user left the screen meanwhile
      return new Promise(function (resolve, reject) {
        var done = false, saving = false;
        var ov = document.createElement('div');
        ov.className = 'cropper';
        ov.innerHTML =
          '<div class="crop-top"><button type="button" class="btn sm light" data-act="cancel">Cancel</button>' +
          '<b>Crop photo</b><button type="button" class="btn sm accent" data-act="use">Use photo ✓</button></div>' +
          '<div class="crop-stage"><canvas></canvas></div>' +
          '<div class="crop-bar"><button type="button" class="btn sm light" data-act="rotate">↻ Rotate</button>' +
          '<button type="button" class="btn sm light" data-act="reset">⤢ Full photo</button></div>' +
          '<p class="crop-hint">Drag the corners to cut out the bill. Drag inside to move.</p>';
        document.body.appendChild(ov);
        document.body.style.overflow = 'hidden';
        var stage = ov.querySelector('.crop-stage'), cv = ov.querySelector('canvas'), g = cv.getContext('2d');
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        var view = { s: 1, ox: 0, oy: 0, w: 0, h: 0 };   // image placement on screen (css px)
        var r = null;                                   // crop rectangle in css px
        var drag = null;

        function layout() {
          if (done) return;
          var W = stage.clientWidth, H = stage.clientHeight;
          if (!W || !H) return;
          cv.width = W * dpr; cv.height = H * dpr;
          cv.style.width = W + 'px'; cv.style.height = H + 'px';
          var pad = 18;
          var s = Math.min((W - pad * 2) / src.width, (H - pad * 2) / src.height);
          view = { s: s, w: src.width * s, h: src.height * s, ox: (W - src.width * s) / 2, oy: (H - src.height * s) / 2 };
          r = { x: view.ox, y: view.oy, w: view.w, h: view.h };
          draw();
        }

        function draw() {
          var W = cv.width / dpr, H = cv.height / dpr;
          g.setTransform(dpr, 0, 0, dpr, 0, 0);
          g.clearRect(0, 0, W, H);
          g.drawImage(src, view.ox, view.oy, view.w, view.h);
          g.fillStyle = 'rgba(0,0,0,.55)';
          g.fillRect(0, 0, W, r.y);
          g.fillRect(0, r.y + r.h, W, H - r.y - r.h);
          g.fillRect(0, r.y, r.x, r.h);
          g.fillRect(r.x + r.w, r.y, W - r.x - r.w, r.h);
          g.strokeStyle = '#fff'; g.lineWidth = 2;
          g.strokeRect(r.x, r.y, r.w, r.h);
          g.strokeStyle = 'rgba(255,255,255,.35)'; g.lineWidth = 1;
          for (var i = 1; i < 3; i++) {
            g.beginPath(); g.moveTo(r.x + r.w * i / 3, r.y); g.lineTo(r.x + r.w * i / 3, r.y + r.h); g.stroke();
            g.beginPath(); g.moveTo(r.x, r.y + r.h * i / 3); g.lineTo(r.x + r.w, r.y + r.h * i / 3); g.stroke();
          }
          g.fillStyle = '#f59e0b';
          [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].forEach(function (p) {
            g.fillRect(p[0] - 7, p[1] - 7, 14, 14);
          });
        }

        function pt(e) { var b = cv.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; }
        function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

        cv.addEventListener('pointerdown', function (e) {
          if (!r || done) return;
          var p = pt(e), c = null;
          [['tl', r.x, r.y], ['tr', r.x + r.w, r.y], ['bl', r.x, r.y + r.h], ['br', r.x + r.w, r.y + r.h]].forEach(function (k) {
            if (!c && Math.abs(p.x - k[1]) <= HANDLE && Math.abs(p.y - k[2]) <= HANDLE) c = k[0];
          });
          if (!c && p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h) c = 'move';
          if (!c) return;
          drag = { c: c, p: p, r: { x: r.x, y: r.y, w: r.w, h: r.h } };
          cv.setPointerCapture(e.pointerId);
          e.preventDefault();
        });
        cv.addEventListener('pointermove', function (e) {
          if (!drag || done) return;
          var p = pt(e), dx = p.x - drag.p.x, dy = p.y - drag.p.y, o = drag.r, MIN = 40;
          var L0 = view.ox, T0 = view.oy, R0 = view.ox + view.w, B0 = view.oy + view.h;
          var x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
          if (drag.c === 'move') {
            var nx = clamp(o.x + dx, L0, R0 - o.w), ny = clamp(o.y + dy, T0, B0 - o.h);
            r = { x: nx, y: ny, w: o.w, h: o.h };
          } else {
            if (drag.c[1] === 'l') x1 = clamp(o.x + dx, L0, x2 - MIN); else x2 = clamp(x2 + dx, x1 + MIN, R0);
            if (drag.c[0] === 't') y1 = clamp(o.y + dy, T0, y2 - MIN); else y2 = clamp(y2 + dy, y1 + MIN, B0);
            r = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
          }
          draw();
          e.preventDefault();
        });
        function end() { drag = null; }
        cv.addEventListener('pointerup', end);
        cv.addEventListener('pointercancel', end);

        function leave() { finish(null); }          // Back button: don't stay on top of another screen
        function finish(err, value) {
          if (done) return;
          done = true;
          close();
          if (err) reject(err); else resolve(value || null);
        }

        function close() {
          window.removeEventListener('resize', layout);
          window.removeEventListener('hashchange', leave);
          freeCanvas(src); freeCanvas(cv);
          document.body.style.overflow = '';
          ov.remove();
        }

        ov.addEventListener('click', function (e) {
          var b = e.target.closest('[data-act]');
          if (!b) return;
          var act = b.dataset.act;
          if (done) return;
          if (act === 'cancel') { finish(null); return; }
          if (saving || !r) return;
          if (act === 'rotate') { try { src = quarterTurn(src); layout(); } catch (x) { finish(x); } return; }
          if (act === 'reset') { layout(); return; }
          if (act === 'use') {
            var sx = (r.x - view.ox) / view.s, sy = (r.y - view.oy) / view.s, sw = r.w / view.s, sh = r.h / view.s;
            var k = Math.min(1, OUT_MAX / Math.max(sw, sh));
            saving = true;
            b.disabled = true; b.textContent = 'Saving…';
            try {
              var out = newCanvas(sw * k, sh * k), w = out.width, h = out.height;
              out.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
              toJpeg(out, 0.72).then(function (blob) { finish(null, { blob: blob, mime: 'image/jpeg', w: w, h: h }); }, finish);
            } catch (x) { finish(x); }
          }
        });

        window.addEventListener('resize', layout);
        window.addEventListener('hashchange', leave);
        layout();
      });
    });
  }

  root.OM = root.OM || {};
  root.OM.crop = crop;
  root.OM.photo = { decode: decode, toJpeg: toJpeg };
})(this);
