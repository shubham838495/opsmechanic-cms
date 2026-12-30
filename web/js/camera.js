/*
 * In-app camera. The phone's own camera app pushes Chrome out of memory on small phones (Android kills the
 * page and the form is lost), so photos are taken inside the page and no other app has to open.
 *
 *   OM.camera.supported()        can this browser show the camera inside the page?
 *   OM.camera.open({title})      → Promise<Blob|null>  (JPEG ≤ 2000 px; null = closed)
 *                                  rejects with err.reason: 'unsupported' | 'insecure' | 'denied' | 'nocamera' |
 *                                  'busy' | 'native' (user asked for the phone camera) | 'error'
 *   OM.camera.take({title, input, type, outletId})
 *                                open(), and when that can't work the native camera behind `input` instead.
 *                                → Promise<Blob|null>  (null = closed, or the photo will arrive through `input`)
 *   OM.camera.pick(input, {type, outletId})   opens a native file input and leaves crash evidence in kv `cameraOpen`
 *   OM.camera.arrived()          a file came back: remove the evidence
 */
(function (root) {
  'use strict';
  var OUT_MAX = 2000;       // longest side of a captured photo
  var SLOW_MS = 8000;       // no picture after this long → offer the phone camera
  var active = false;       // one camera at a time (double taps)

  function camErr(reason, message) { var e = new Error(message); e.name = 'CameraError'; e.reason = reason; return e; }

  function supported() {
    return !!(root.isSecureContext && root.navigator.mediaDevices && root.navigator.mediaDevices.getUserMedia);
  }

  // ───────────── crash evidence: kv `cameraOpen` exists only while a camera / picker is open ─────────────

  var marks = Promise.resolve(), marked = false;
  function mark(how, ctx) {
    marked = true;
    var v = { at: new Date().toISOString(), how: how, type: (ctx && ctx.type) || '', outletId: (ctx && ctx.outletId) || '', hash: location.hash };
    marks = marks.then(function () { return OM.db.put('kv', v, 'cameraOpen'); }).catch(function () {});
  }
  function unmark() {
    if (!marked) return;
    marked = false;
    marks = marks.then(function () { return OM.db.del('kv', 'cameraOpen'); }).catch(function () {});
  }
  // Back on the page without a reload: the phone survived.
  document.addEventListener('visibilitychange', function () { if (!document.hidden && !active) unmark(); });
  root.addEventListener('focus', function () { if (!active) unmark(); });

  /** Must run inside a tap: browsers ignore a scripted click otherwise. */
  function pick(input, ctx) {
    mark('native', ctx);
    input.click();
  }

  // ───────────── camera screen ─────────────

  var WHY = {
    insecure: 'The camera needs the secure (https) address of the app.',
    unsupported: 'This browser cannot show the camera inside the app.',
    denied: 'Camera is blocked for this app. To use it here, allow Camera in the browser\'s site settings.',
    nocamera: 'No camera was found on this device.',
    busy: 'The camera is being used by another app.',
    error: 'The camera could not be started.'
  };

  function reasonOf(e) {
    var n = (e && e.name) || '';
    if (n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError') return 'denied';
    if (n === 'NotFoundError' || n === 'DevicesNotFoundError' || n === 'OverconstrainedError') return 'nocamera';
    if (n === 'NotReadableError' || n === 'TrackStartError' || n === 'AbortError') return 'busy';
    if (n === 'NotSupportedError' || n === 'TypeError') return 'unsupported';
    return 'error';
  }

  function getStream() {
    var md = root.navigator.mediaDevices;
    return md.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } } })
      .catch(function (e) {
        if (e && e.name === 'OverconstrainedError') return md.getUserMedia({ audio: false, video: true });
        throw e;
      });
  }

  function stopStream(s) { if (s) s.getTracks().forEach(function (t) { t.onended = null; t.stop(); }); }

  function open(opts) {
    opts = opts || {};
    if (active) return Promise.resolve(null);
    if (!root.isSecureContext) return Promise.reject(camErr('insecure', WHY.insecure));
    if (!supported()) return Promise.reject(camErr('unsupported', WHY.unsupported));
    active = true;
    return new Promise(function (resolve, reject) {
      var stream = null, run = 0, done = false, shooting = false, torch = false, slow = null;
      var ov = document.createElement('div');
      ov.className = 'cam';
      ov.setAttribute('role', 'dialog');
      ov.setAttribute('aria-label', 'Camera');
      ov.innerHTML = '<div class="cam-top"><button type="button" class="cam-ic" data-c="close" aria-label="Close camera">✕</button><b></b>' +
        '<button type="button" class="cam-ic" data-c="torch" aria-label="Flash light" aria-pressed="false" hidden>🔦</button></div>' +
        '<div class="cam-stage"><video playsinline muted autoplay></video>' +
        '<div class="cam-msg"><div class="spin"></div><p>Starting camera…</p>' +
        '<button type="button" class="btn sm accent" data-c="retry" hidden>↻ Try again</button>' +
        '<button type="button" class="btn sm light" data-c="native" hidden>Use phone camera</button></div></div>' +
        '<div class="cam-bar"><p>Keep the whole bill in the picture</p>' +
        '<button type="button" class="cam-shot" data-c="shot" aria-label="Take photo" disabled><i></i></button></div>';
      ov.querySelector('b').textContent = opts.title || 'Take photo';
      document.body.appendChild(ov);
      var oldOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      var video = ov.querySelector('video'), msg = ov.querySelector('.cam-msg');
      function el(c) { return ov.querySelector('[data-c="' + c + '"]'); }
      video.muted = true;        // iOS reads the property, not only the attribute

      function say(text, stuck) {
        msg.hidden = !text;
        msg.querySelector('p').textContent = text || '';
        msg.querySelector('.spin').hidden = stuck;
        el('retry').hidden = !stuck;
        el('native').hidden = !stuck;
      }

      function halt() {
        run++;                   // a stream that arrives late is stopped at once
        clearTimeout(slow);
        stopStream(stream);
        stream = null; torch = false;
        video.srcObject = null;
        el('shot').disabled = true;
        el('torch').hidden = true;
        el('torch').setAttribute('aria-pressed', 'false');
      }

      function finish(err, blob) {
        if (done) return;
        done = true;
        halt();
        document.removeEventListener('visibilitychange', onVis);
        root.removeEventListener('pagehide', halt);
        root.removeEventListener('pageshow', onVis);
        root.removeEventListener('hashchange', onLeave);
        document.body.style.overflow = oldOverflow;
        ov.remove();
        active = false;
        if (err) reject(err); else resolve(blob || null);
      }

      function begin() {
        halt();
        var me = run;
        say('Starting camera…', false);
        slow = setTimeout(function () {
          if (me !== run || done) return;
          el('native').hidden = false;       // still waiting (or the permission question is still open)
          msg.querySelector('p').textContent = 'Waiting for the camera… Tap Allow if the phone asks.';
        }, SLOW_MS);
        getStream().then(function (s) {
          if (me !== run || done) return stopStream(s);
          stream = s;
          var track = s.getVideoTracks()[0];
          track.onended = function () { if (me === run) { halt(); say('The camera stopped.', true); } };
          video.onloadeddata = video.onplaying = function () {
            if (me !== run || !video.videoWidth) return;
            clearTimeout(slow);
            say('', false);
            el('shot').disabled = false;
          };
          video.srcObject = s;
          var p = video.play();
          if (p && p.catch) p.catch(function () {});
          var caps = {};
          try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { /* older browsers */ }
          if (caps.torch) el('torch').hidden = false;
          if (caps.focusMode && caps.focusMode.indexOf('continuous') !== -1) {
            track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(function () {});
          }
        }).catch(function (e) {
          if (me !== run || done) return;
          var why = reasonOf(e);
          finish(camErr(why, WHY[why]));
        });
      }

      function shoot() {
        if (shooting || !stream || !video.videoWidth) return;
        shooting = true;
        el('shot').disabled = true;
        var c = document.createElement('canvas');
        function failed() {
          c.width = c.height = 0;
          shooting = false;
          if (done) return;
          halt();
          say('Could not take the photo.', true);
        }
        try {
          var k = Math.min(1, OUT_MAX / Math.max(video.videoWidth, video.videoHeight));
          c.width = Math.round(video.videoWidth * k); c.height = Math.round(video.videoHeight * k);
          c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
          video.pause();
          ov.classList.add('shot');
          var late = setTimeout(function () { late = null; failed(); }, 10000);
          c.toBlob(function (b) {
            if (!late) return;
            clearTimeout(late);
            if (!b) return failed();
            c.width = c.height = 0;
            finish(null, b);
          }, 'image/jpeg', 0.9);
        } catch (e) { failed(); }
      }

      function onVis() {
        if (document.hidden) return halt();      // never hold the camera in the background
        if (!stream && !shooting) begin();
      }
      function onLeave() { finish(null, null); }
      document.addEventListener('visibilitychange', onVis);
      root.addEventListener('pagehide', halt);
      root.addEventListener('pageshow', onVis);
      root.addEventListener('hashchange', onLeave);

      ov.addEventListener('click', function (e) {
        var b = e.target.closest('[data-c]');
        if (!b) return;
        var a = b.dataset.c;
        if (a === 'close') finish(null, null);
        else if (a === 'shot') shoot();
        else if (a === 'retry') { ov.classList.remove('shot'); begin(); }
        else if (a === 'native') finish(camErr('native', ''));
        else if (a === 'torch' && stream) {
          var want = !torch;
          stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: want }] }).then(function () {
            torch = want;
            b.setAttribute('aria-pressed', String(torch));
          }, function () { b.hidden = true; });
        }
      });
      begin();
    });
  }

  /** Sheet with a real button, for when the browser would block a scripted click on the file input. */
  function askNative(why, go) {
    var ov = document.createElement('div');
    ov.className = 'sheet cam-fallback';
    ov.innerHTML = '<div class="sheet-card"><h2>Use the phone camera</h2><p class="muted"></p>' +
      '<div class="pick"><button type="button" class="btn accent" data-n="go">📷 Use phone camera</button>' +
      '<button type="button" class="btn light" data-n="x">Cancel</button></div></div>';
    ov.querySelector('p').textContent = why;
    document.body.appendChild(ov);
    function close() { root.removeEventListener('hashchange', close); ov.remove(); }
    root.addEventListener('hashchange', close);
    ov.addEventListener('click', function (e) {
      var b = e.target.closest('[data-n]');
      if (e.target !== ov && !b) return;
      close();
      if (b && b.dataset.n === 'go') go();
    });
  }

  function take(o) {
    if (active) return Promise.resolve(null);
    if (!supported()) { pick(o.input, o); return Promise.resolve(null); }   // still inside the tap
    mark('inapp', o);
    return open({ title: o.title }).then(function (b) { unmark(); return b; }, function (e) {
      unmark();
      var ua = root.navigator.userActivation;
      if (e.reason === 'native' || (ua && ua.isActive)) pick(o.input, o);
      else askNative(e.message || WHY.error, function () { pick(o.input, o); });
      return null;
    });
  }

  root.OM = root.OM || {};
  root.OM.camera = { supported: supported, open: open, take: take, pick: pick, arrived: unmark };
})(this);
