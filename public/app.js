// Bibliothèque — améliorations progressives (l'application fonctionne aussi sans JavaScript).
(function () {
  'use strict';

  // Confirmation avant les actions sensibles
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var msg = form.getAttribute('data-confirm') || (e.submitter && e.submitter.getAttribute('data-confirm'));
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }

    // « J'aime » et favoris sans rechargement de la page
    if (form.getAttribute('data-ajax') === 'toggle' && window.fetch) {
      e.preventDefault();
      var btn = form.querySelector('button');
      if (btn.disabled) return;
      btn.disabled = true;
      var data = new URLSearchParams(new FormData(form));
      fetch(form.action, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: data.toString()
      }).then(function (r) {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      }).then(function (res) {
        btn.classList.toggle('on', !!res.on);
        btn.setAttribute('aria-pressed', res.on ? 'true' : 'false');
        var c = btn.querySelector('[data-count]');
        if (c) c.textContent = res.count ? String(res.count) : '';
      }).catch(function () {
        form.removeAttribute('data-ajax');
        form.submit(); // repli : envoi classique
      }).then(function () { btn.disabled = false; });
    }
  });

  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;

    // Lignes de tableau cliquables
    var row = t.closest('tr[data-href]');
    if (row && !t.closest('a, button, input, select, form, summary, details')) {
      window.location.href = row.getAttribute('data-href');
      return;
    }
    var dismiss = t.closest('[data-dismiss]');
    if (dismiss) { dismiss.parentElement.remove(); return; }
    var copy = t.closest('[data-copy]');
    if (copy && navigator.clipboard) {
      navigator.clipboard.writeText(copy.getAttribute('data-copy')).then(function () {
        copy.classList.add('copied');
        copy.setAttribute('title', 'Copié !');
      });
      return;
    }
    if (t.closest('[data-back]') && history.length > 1) { e.preventDefault(); history.back(); return; }
    if (t.closest('[data-toggle-sidebar]')) { document.getElementById('sidebar').classList.toggle('open'); return; }

    // Barre de mise en forme de l'éditeur
    var md = t.closest('[data-md]');
    if (md) {
      var area = md.closest('.editor').querySelector('textarea');
      format(area, md.getAttribute('data-md'));
    }
  });

  function format(area, kind) {
    var s = area.selectionStart, e = area.selectionEnd, v = area.value;
    var sel = v.slice(s, e);
    var before = '', after = '', text = sel;
    if (kind === '**' || kind === '*') { before = after = kind; text = sel || 'texte'; }
    else if (kind === 'code') { before = after = '`'; text = sel || 'code'; }
    else if (kind === 'link') { before = '['; after = '](https://)'; text = sel || 'texte du lien'; }
    else if (kind === 'list' || kind === 'quote') {
      var p = kind === 'list' ? '- ' : '> ';
      text = (sel || 'élément').split('\n').map(function (l) { return p + l; }).join('\n');
      if (s > 0 && v[s - 1] !== '\n') before = '\n';
    }
    area.setRangeText(before + text + after, s, e, 'end');
    if (!sel && (kind === '**' || kind === '*' || kind === 'code' || kind === 'link')) {
      area.setSelectionRange(s + before.length, s + before.length + text.length);
    }
    area.focus();
  }

  // Ctrl/Cmd + Entrée : envoyer le formulaire depuis une zone de texte
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.matches && e.target.matches('textarea')) {
      var f = e.target.form;
      if (f) { e.preventDefault(); if (f.requestSubmit) f.requestSubmit(); else f.submit(); }
    }
  });

  // Filtres qui se soumettent automatiquement
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-autosubmit]') && e.target.form) e.target.form.submit();
  });

  // Fermer les menus déroulants en cliquant ailleurs
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.menu[open]').forEach(function (d) {
      if (!d.contains(e.target)) d.removeAttribute('open');
    });
  });

  // Connexion unique depuis le portail : /sso#access_token=…
  var sso = document.querySelector('form[data-sso]');
  if (sso) {
    var m = /(?:^#|&)access_token=([\w.-]+)/.exec(window.location.hash);
    history.replaceState(null, '', window.location.pathname); // le jeton disparaît de l'adresse et de l'historique
    if (m) {
      sso.querySelector('[name=access_token]').value = m[1];
      sso.submit();
    } else {
      var p = document.createElement('div');
      p.className = 'flash flash-error';
      p.innerHTML = '<span></span>';
      p.firstChild.textContent = 'Lien de connexion incomplet. Rouvrez la bibliothèque depuis le portail.';
      sso.appendChild(p);
    }
  }
})();

// Menu latéral : chaque clic recharge la page, ce qui ramenait le menu tout en haut
// et faisait disparaître l'onglet ouvert quand il était en bas de la liste.
// On garde la position de défilement du menu d'une page à l'autre (dans l'onglet du
// navigateur) et on s'assure que l'onglet ouvert reste visible.
(function () {
  'use strict';
  var nav = document.querySelector('#sidebar .nav');
  if (!nav) return;
  var KEY = 'menu-lateral-defilement';

  try {
    var saved = sessionStorage.getItem(KEY);
    if (saved !== null) nav.scrollTop = Number(saved) || 0;
  } catch (err) { /* stockage indisponible : le menu repart simplement du haut */ }

  // Lien direct, menu plus court… : l'onglet ouvert est ramené au milieu s'il est caché
  var active = nav.querySelector('.nav-item.active');
  if (active) {
    var box = nav.getBoundingClientRect();
    var item = active.getBoundingClientRect();
    if (item.top < box.top || item.bottom > box.bottom) {
      nav.scrollTop += item.top - box.top - (box.height - item.height) / 2;
    }
  }

  function save() {
    try { sessionStorage.setItem(KEY, String(Math.round(nav.scrollTop))); } catch (err) { /* rien à faire */ }
  }
  nav.addEventListener('click', save);
  window.addEventListener('pagehide', save);
})();
