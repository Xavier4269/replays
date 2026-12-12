// Bibliothèque — envoi des fichiers (direct vers le stockage, reprenable) et lecteur de replays.
(function () {
  'use strict';

  var MB = 1024 * 1024;

  function clock(s) {
    s = Math.max(0, Math.floor(s || 0));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    var mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0');
  }
  function size(n) {
    if (n < 1024) return n + ' o';
    var u = ['Ko', 'Mo', 'Go', 'To'], i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toLocaleString('fr-BE', { maximumFractionDigits: 1 }) + ' ' + u[i];
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }

  // ---------------------------------------------------------------------------
  // Appels à l'application (JSON, jeton CSRF)
  // ---------------------------------------------------------------------------
  function api(url, csrf, data) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': csrf },
      body: new URLSearchParams(data || {}).toString()
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('Erreur ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }

  /** Requête XHR (seule façon de suivre la progression d'un envoi). */
  function xhr(method, url, headers, body, onProgress, register) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open(method, url, true);
      Object.keys(headers || {}).forEach(function (k) { x.setRequestHeader(k, headers[k]); });
      if (onProgress && x.upload) x.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded); };
      x.onload = function () { resolve(x); };
      x.onerror = function () { var e = new Error('Connexion interrompue'); e.network = true; reject(e); };
      x.onabort = function () { var e = new Error('Envoi annulé'); e.aborted = true; reject(e); };
      if (register) register(x);
      x.send(body);
    });
  }

  /** Durée d'une vidéo ou d'un audio lue localement, avant l'envoi (sans rien transmettre). */
  function localDuration(file) {
    return new Promise(function (resolve) {
      if (!/^(video|audio)\//.test(file.type)) return resolve('');
      var el = document.createElement(file.type.indexOf('video') === 0 ? 'video' : 'audio');
      var url = URL.createObjectURL(file);
      var done = function (v) { URL.revokeObjectURL(url); resolve(v); };
      el.preload = 'metadata';
      el.onloadedmetadata = function () { done(isFinite(el.duration) ? String(Math.round(el.duration)) : ''); };
      el.onerror = function () { done(''); };
      setTimeout(function () { done(''); }, 8000);
      el.src = url;
    });
  }

  // ---------------------------------------------------------------------------
  // Envoi reprenable (protocole TUS de Supabase Storage, jeton signé dans x-signature)
  // ---------------------------------------------------------------------------
  function tusUpload(job) {
    var t = job.ticket, file = job.file, chunk = job.chunkSize || 6 * MB;
    var key = 'bib-tus:' + job.fileId;
    var uploadUrl = null, offset = 0;
    var headers = function (extra) {
      var h = { 'Tus-Resumable': '1.0.0', 'x-signature': t.token };
      Object.keys(extra || {}).forEach(function (k) { h[k] = extra[k]; });
      return h;
    };

    function create() {
      var meta = ['bucketName ' + b64(t.bucket), 'objectName ' + b64(t.objectName), 'contentType ' + b64(t.contentType), 'cacheControl ' + b64('3600')].join(',');
      return fetch(t.tusEndpoint, { method: 'POST', headers: headers({ 'Upload-Length': String(file.size), 'Upload-Metadata': meta, 'x-upsert': 'true' }) })
        .then(function (r) {
          var loc = r.headers.get('Location');
          if (r.status !== 201 || !loc) { var e = new Error('Envoi reprenable indisponible (' + r.status + ')'); e.fallback = true; throw e; }
          uploadUrl = new URL(loc, t.tusEndpoint).href;
          offset = 0;
          try { localStorage.setItem(key, uploadUrl); } catch (e2) { /* stockage local plein ou désactivé */ }
        }, function () { var e = new Error('Envoi reprenable indisponible'); e.fallback = true; throw e; });
    }

    function resume() {
      var saved = null;
      try { saved = localStorage.getItem(key); } catch (e) { /* ignoré */ }
      if (!saved) return create();
      return fetch(saved, { method: 'HEAD', headers: headers() }).then(function (r) {
        var o = r.headers.get('Upload-Offset');
        if (r.ok && o !== null) { uploadUrl = saved; offset = Number(o); job.resumed = offset > 0; return; }
        return create();
      }, create);
    }

    function patch(attempt) {
      if (job.cancelled) return Promise.reject(Object.assign(new Error('Envoi annulé'), { aborted: true }));
      if (offset >= file.size) return Promise.resolve();
      var end = Math.min(offset + chunk, file.size);
      var base = offset;
      return xhr('PATCH', uploadUrl, headers({ 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' }),
        file.slice(offset, end), function (loaded) { job.progress(base + loaded); }, function (x) { job.xhr = x; })
        .then(function (x) {
          if (x.status === 204 || x.status === 200) {
            var o = x.getResponseHeader('Upload-Offset');
            offset = o !== null ? Number(o) : end;
            job.progress(offset);
            return patch(0);
          }
          if (x.status === 401 || x.status === 403) {
            // Jeton expiré (2 h) : on en demande un nouveau pour le même fichier, puis on continue
            if (attempt > 2) throw new Error('Autorisation d’envoi refusée (' + x.status + ')');
            return api('/api/fichiers/' + job.fileId + '/renouveler', job.csrf).then(function (j) { t = j.ticket; return patch(attempt + 1); });
          }
          if (x.status === 404 || x.status === 410) {
            // Envoi expiré côté stockage : on recommence proprement depuis le début
            if (attempt > 1) throw new Error('Envoi expiré');
            try { localStorage.removeItem(key); } catch (e) { /* ignoré */ }
            return create().then(function () { return patch(attempt + 1); });
          }
          if (x.status === 409 && attempt < 5) return resync().then(function () { return patch(attempt + 1); });
          throw Object.assign(new Error('Stockage : erreur ' + x.status), { retry: x.status >= 500 });
        })
        .catch(function (e) {
          if (e.aborted || (!e.network && !e.retry) || attempt >= 6) throw e;
          // Coupure réseau ou erreur passagère : attente croissante, resynchronisation, reprise
          return sleep(Math.min(30000, 1000 * Math.pow(2, attempt))).then(resync).then(function () { return patch(attempt + 1); });
        });
    }

    function resync() {
      return fetch(uploadUrl, { method: 'HEAD', headers: headers() }).then(function (r) {
        var o = r.headers.get('Upload-Offset');
        if (r.ok && o !== null) offset = Number(o);
      }, function () { /* hors ligne : on réessaiera */ });
    }

    return resume().then(function () { return patch(0); }).then(function () {
      try { localStorage.removeItem(key); } catch (e) { /* ignoré */ }
    });
  }

  /** Envoi simple en une requête (petits fichiers, stockage local, ou repli). */
  function putUpload(job, attempt) {
    attempt = attempt || 0;
    var t = job.ticket;
    var headers = { 'Content-Type': t.contentType };
    if (t.mode === 'supabase') { headers['x-upsert'] = 'true'; headers['cache-control'] = 'max-age=3600'; }
    else headers['X-CSRF-Token'] = job.csrf;
    return xhr('PUT', t.putUrl, headers, job.file, job.progress, function (x) { job.xhr = x; }).then(function (x) {
      if (x.status >= 200 && x.status < 300) return;
      var msg = 'Stockage : erreur ' + x.status;
      try { var j = JSON.parse(x.responseText); msg = j.error || j.message || msg; } catch (e) { /* réponse non JSON */ }
      if (x.status === 413) msg = 'Fichier trop volumineux pour le stockage (limite du projet Supabase).';
      throw Object.assign(new Error(msg), { retry: x.status >= 500 });
    }).catch(function (e) {
      if (e.aborted || (!e.network && !e.retry) || attempt >= 3) throw e;
      return sleep(2000 * (attempt + 1)).then(function () { return putUpload(job, attempt + 1); });
    });
  }

  // ---------------------------------------------------------------------------
  // Zone d'envoi
  // ---------------------------------------------------------------------------
  document.querySelectorAll('[data-uploader]').forEach(function (box) {
    var csrf = box.getAttribute('data-csrf');
    var itemId = box.getAttribute('data-item');
    var max = Number(box.getAttribute('data-max'));
    var input = box.querySelector('[data-files]');
    var drop = box.querySelector('[data-drop]');
    var list = box.querySelector('[data-list]');
    var active = 0, failed = 0, done = 0;

    window.addEventListener('beforeunload', function (e) {
      if (active > 0) { e.preventDefault(); e.returnValue = ''; }
    });

    function row(file) {
      var li = document.createElement('li');
      li.innerHTML = '<div class="up-head"><strong></strong><small class="muted"></small><button type="button" class="btn btn-ghost btn-sm" data-cancel>Annuler</button></div>' +
        '<div class="up-bar"><span></span></div><small class="up-status muted">En attente…</small>';
      li.querySelector('strong').textContent = file.name;
      li.querySelector('small').textContent = size(file.size);
      list.appendChild(li);
      return li;
    }

    function send(file) {
      var li = row(file);
      var bar = li.querySelector('.up-bar span');
      var status = li.querySelector('.up-status');
      var cancel = li.querySelector('[data-cancel]');
      var job = { file: file, csrf: csrf, cancelled: false, xhr: null, fileId: null };
      var started = Date.now();
      var setStatus = function (text, cls) { status.textContent = text; status.className = 'up-status ' + (cls || 'muted'); };
      job.progress = function (n) {
        var pct = Math.min(100, (n / file.size) * 100);
        bar.style.width = pct.toFixed(1) + '%';
        var secs = (Date.now() - started) / 1000;
        var speed = secs > 1 ? n / secs : 0;
        setStatus(Math.floor(pct) + ' %' + (speed ? ' · ' + size(speed) + '/s' + (pct < 100 ? ' · reste ~' + clock((file.size - n) / speed) : '') : '') + (job.resumed ? ' · envoi repris' : ''));
      };
      cancel.onclick = function () {
        job.cancelled = true;
        if (job.xhr) job.xhr.abort();
        if (job.fileId) api('/fichiers/' + job.fileId + '/abandonner', csrf).catch(function () {});
      };

      if (file.size > max) { li.classList.add('is-error'); setStatus('Trop volumineux : ' + size(max) + ' maximum.', 'neg'); failed++; return Promise.resolve(); }
      if (!file.size) { li.classList.add('is-error'); setStatus('Fichier vide.', 'neg'); failed++; return Promise.resolve(); }

      active++;
      var duration = '';
      return localDuration(file).then(function (d) {
        duration = d;
        setStatus('Préparation…');
        return api('/api/fichiers/preparer', csrf, { item: itemId, name: file.name, size: file.size });
      }).then(function (j) {
        job.fileId = j.fileId;
        job.ticket = j.ticket;
        job.chunkSize = j.chunkSize;
        started = Date.now();
        if (j.ticket.mode === 'supabase' && file.size > j.chunkSize) {
          return tusUpload(job).catch(function (e) {
            if (!e.fallback) throw e;
            job.progress(0);
            return putUpload(job); // repli : envoi en une fois
          });
        }
        return putUpload(job);
      }).then(function () {
        setStatus('Vérification du fichier…');
        return api('/api/fichiers/' + job.fileId + '/terminer', csrf, { duration: duration });
      }).then(function () {
        bar.style.width = '100%';
        li.classList.add('is-done');
        cancel.remove();
        setStatus('Envoyé et vérifié ✓', 'pos');
        done++;
      }).catch(function (e) {
        li.classList.add('is-error');
        cancel.remove();
        var transient = e.network || e.retry || !e.status || e.status >= 500;
        setStatus(e.aborted ? 'Envoi annulé.' : (e.message || 'Échec de l’envoi.') + (transient ? ' Resélectionnez le fichier : l’envoi reprendra où il s’est arrêté.' : ''), 'neg');
        failed++;
      }).then(function () { active--; });
    }

    /** Bilan une fois TOUTE la file traitée : actualisation si tout est passé, sinon message et lien. */
    function summary() {
      if (!done) return;
      if (!failed) {
        var p = document.createElement('p');
        p.className = 'flash flash-success';
        p.innerHTML = '<span>Fichiers ajoutés : actualisation de la page…</span>';
        box.appendChild(p);
        setTimeout(function () { window.location.reload(); }, 1200);
        return;
      }
      var a = document.createElement('p');
      a.className = 'flash flash-info';
      a.innerHTML = '<span></span>';
      a.firstChild.textContent = done + ' fichier(s) envoyé(s), ' + failed + ' en échec. ';
      var link = document.createElement('a');
      link.href = window.location.pathname;
      link.textContent = 'Actualiser la page';
      a.firstChild.appendChild(link);
      box.appendChild(a);
    }

    var running = Promise.resolve();
    function queue(files) {
      var list = Array.prototype.slice.call(files);
      // Envois l'un après l'autre (plus fiable sur une connexion moyenne) ; un nouveau lot attend le précédent
      running = running.then(function () {
        failed = 0; done = 0; active++;
        return list.reduce(function (p, f) { return p.then(function () { return send(f); }); }, Promise.resolve())
          .then(function () { active--; summary(); });
      });
    }

    input.addEventListener('change', function () { if (input.files.length) queue(input.files); input.value = ''; });
    ['dragenter', 'dragover'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
    drop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files.length) queue(e.dataTransfer.files); });
    if (window.location.hash === '#fichiers') box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  // ---------------------------------------------------------------------------
  // Lecteur : lien signé obtenu au clic, reprise de lecture, vitesse, chapitres,
  // renouvellement automatique du lien s'il expire pendant une longue pause
  // ---------------------------------------------------------------------------
  document.querySelectorAll('[data-player]').forEach(function (p) {
    var id = p.getAttribute('data-file');
    var media = p.querySelector('.player-media');
    var start = p.querySelector('[data-start]');
    var resumeBtn = p.querySelector('[data-resume]');
    var speed = p.querySelector('[data-speed]');
    var errBox = p.querySelector('[data-error]');
    var chapters = Array.prototype.slice.call(p.querySelectorAll('[data-seek]'));
    var posKey = 'bib-pos:' + id;
    var loaded = false, loading = null, retries = 0, lastSave = 0;

    function showError(msg) { errBox.hidden = false; errBox.firstChild.textContent = msg; }

    function load(autoplay, at) {
      if (loading) return loading;
      errBox.hidden = true;
      p.classList.add('is-loading');
      loading = fetch('/fichiers/' + id + '/lecture', { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Lecture impossible.'); return j; }); })
        .then(function (j) {
          if (at) media.addEventListener('loadedmetadata', function once() { media.removeEventListener('loadedmetadata', once); media.currentTime = at; }, false);
          media.src = j.url;
          loaded = true;
          p.classList.add('is-loaded');
          media.playbackRate = Number(speed.value) || 1;
          if (autoplay) { var pr = media.play(); if (pr && pr.catch) pr.catch(function () { /* lecture bloquée : l'utilisateur cliquera */ }); }
        })
        .catch(function (e) { showError(e.message); })
        .then(function () { p.classList.remove('is-loading'); loading = null; });
      return loading;
    }

    function playAt(t) {
      if (!loaded) return load(true, t);
      media.currentTime = t;
      var pr = media.play();
      if (pr && pr.catch) pr.catch(function () {});
    }

    start.addEventListener('click', function () { load(true, 0); });
    chapters.forEach(function (b) { b.addEventListener('click', function () { playAt(Number(b.getAttribute('data-seek')) || 0); }); });
    speed.addEventListener('change', function () { media.playbackRate = Number(speed.value) || 1; });
    media.addEventListener('loadedmetadata', function () { media.playbackRate = Number(speed.value) || 1; });

    // Reprendre là où l'on s'était arrêté (mémorisé sur cet appareil uniquement)
    var saved = 0;
    try { saved = Number(localStorage.getItem(posKey)) || 0; } catch (e) { /* ignoré */ }
    var total = Number(p.getAttribute('data-duration')) || 0;
    if (saved > 15 && (!total || saved < total - 15)) {
      resumeBtn.hidden = false;
      resumeBtn.textContent = '↺ Reprendre à ' + clock(saved);
      resumeBtn.addEventListener('click', function () { resumeBtn.hidden = true; playAt(saved); });
    }

    media.addEventListener('timeupdate', function () {
      var now = Date.now();
      if (now - lastSave > 5000 && media.currentTime > 0) {
        lastSave = now;
        try { localStorage.setItem(posKey, String(Math.floor(media.currentTime))); } catch (e) { /* ignoré */ }
      }
      var current = null;
      chapters.forEach(function (b) { if (Number(b.getAttribute('data-seek')) <= media.currentTime + 0.5) current = b; });
      chapters.forEach(function (b) { b.classList.toggle('current', b === current); });
    });
    media.addEventListener('play', function () { resumeBtn.hidden = true; retries = 0; });
    media.addEventListener('ended', function () { try { localStorage.removeItem(posKey); } catch (e) { /* ignoré */ } });
    media.addEventListener('error', function () {
      if (!loaded) return;
      // Lien expiré ou coupure : nouveau lien signé, reprise au même endroit
      if (retries++ < 2) {
        var t = media.currentTime, wasPlaying = !media.paused || media.autoplay;
        loaded = false;
        load(wasPlaying, t);
      } else {
        showError('Lecture impossible : format non pris en charge par ce navigateur, ou connexion interrompue. Rechargez la page, ou téléchargez le fichier.');
      }
    });
  });
})();
