/*
 * Full-screen crop + rotate for bill / voucher photos.
 * OM.crop(file) → Promise<{ blob, mime, w, h } | null>   (null = user cancelled)
 * Output is a JPEG no larger than 1600 px on its long side (~150–400 KB), ready to upload.
 */
(function (root) {
  'use strict';
  var OUT_MAX = 1600;      // longest side of the uploaded photo
  var WORK_MAX = 2400;     // longest side kept in memory while editing (protects older phones)
  var HANDLE = 28;         // touch area of a corner, px

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { resolve({ img: img, url: url }); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('This file is not a photo the phone can read.')); };
      img.src = url;
    });
  }

  /** Draws the image into a canvas no bigger than WORK_MAX, turned by `turns` × 90°. */
  function workCanvas(img, turns) {
    var s = Math.min(1, WORK_MAX / Math.max(img.naturalWidth, img.naturalHeight));
    var w = Math.round(img.naturalWidth * s), h = Math.round(img.naturalHeight * s);
    var c = document.createElement('canvas');
    var side = turns % 2 === 1;
    c.width = side ? h : w; c.height = side ? w : h;
    var g = c.getContext('2d');
    g.translate(c.width / 2, c.height / 2);
    g.rotate(turns * Math.PI / 2);
    g.drawImage(img, -w / 2, -h / 2, w, h);
    return c;
  }

  function crop(file) {
    return loadImage(file).then(function (L) {
      return new Promise(function (resolve, reject) {
        var turns = 0, src = workCanvas(L.img, 0);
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
          var W = stage.clientWidth, H = stage.clientHeight;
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
          if (!drag) return;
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

        function close() {
          window.removeEventListener('resize', layout);
          URL.revokeObjectURL(L.url);
          document.body.style.overflow = '';
          ov.remove();
        }

        ov.addEventListener('click', function (e) {
          var b = e.target.closest('[data-act]');
          if (!b) return;
          var act = b.dataset.act;
          if (act === 'cancel') { close(); resolve(null); return; }
          if (act === 'rotate') { turns = (turns + 1) % 4; src = workCanvas(L.img, turns); layout(); return; }
          if (act === 'reset') { layout(); return; }
          if (act === 'use') {
            var sx = (r.x - view.ox) / view.s, sy = (r.y - view.oy) / view.s, sw = r.w / view.s, sh = r.h / view.s;
            var k = Math.min(1, OUT_MAX / Math.max(sw, sh));
            var out = document.createElement('canvas');
            out.width = Math.max(1, Math.round(sw * k)); out.height = Math.max(1, Math.round(sh * k));
            var og = out.getContext('2d');
            og.fillStyle = '#fff'; og.fillRect(0, 0, out.width, out.height);
            og.drawImage(src, sx, sy, sw, sh, 0, 0, out.width, out.height);
            b.disabled = true; b.textContent = 'Saving…';
            out.toBlob(function (blob) {
              close();
              if (!blob) return reject(new Error('Could not process the photo. Try again.'));
              resolve({ blob: blob, mime: 'image/jpeg', w: out.width, h: out.height });
            }, 'image/jpeg', 0.72);
          }
        });

        window.addEventListener('resize', layout);
        requestAnimationFrame(layout);
      });
    });
  }

  root.OM = root.OM || {};
  root.OM.crop = crop;
})(this);
