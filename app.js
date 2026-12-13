/* Gordon's Corner: Gordon's app (index.html). Plain JS, no build step. */
(function () {
  'use strict';

  var api = window.GCApi;
  var root = document.getElementById('app');
  var MAX_REC_SEC = 600;   // 10 minutes
  var WARN_REC_SEC = 540;  // gentle warning at 9 minutes
  var MIN_REC_MS = 1000;   // shorter clips are a slip of the finger
  var MAX_TEXT_CHARS = 40000;    // typing limit per box
  var MAX_ANSWER_CHARS = 47000;  // the back end refuses answers over 49,000 characters (as JSON)
  var AUTOSAVE_MS = 2000;        // send typed words after this long a pause
  // Admin preview (index.html?admin=KEY): look around, but never save over Gordon's answers.
  var PREVIEW = !api.demo && api.isAdmin();

  /* ---------------- Small helpers ---------------- */

  function el(tag, props, kids) {
    var node = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (key) {
      var v = props[key];
      if (v == null || v === false) return;
      if (key === 'text') node.textContent = v;
      else if (key === 'className') node.className = v;
      else if (key.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(key.slice(2), v);
      else if (key === 'value') node.value = v;
      else if (key === 'checked') node.checked = !!v;
      else node.setAttribute(key, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) {
      if (c == null || c === false) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
  function nowIso() { return new Date().toISOString(); }
  function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  function svgIcon(name) {
    var paths = {
      mic: '<path d="M12 15a3.5 3.5 0 0 0 3.5-3.5v-6a3.5 3.5 0 0 0-7 0v6A3.5 3.5 0 0 0 12 15Z"/><path d="M18.5 11.5a6.5 6.5 0 0 1-13 0M12 18v3.5M8.5 21.5h7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
      stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
      camera: '<path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.8l1.4-2h4.6l1.4 2h1.8A2.5 2.5 0 0 1 20 8.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12.5" r="3.4" fill="none" stroke="currentColor" stroke-width="1.8"/>'
    };
    var span = document.createElement('span');
    span.className = 'icon';
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = '<svg viewBox="0 0 24 24" width="100%" height="100%" fill="currentColor">' + paths[name] + '</svg>';
    return span;
  }

  /* ---------------- Local storage: cache, drafts, pending queue ---------------- */

  var storageFull = false; // a localStorage write failed: work is only in memory until the server has it
  function store(key, value) {
    if (PREVIEW) return true;
    var ok = api.lsSet(key, value);
    if (!ok) storageFull = true;
    return ok;
  }

  function cacheGet(mid) { return api.lsGet('gc_cache_' + mid, {}) || {}; }
  function cacheSet(mid, qid, answer) {
    var c = cacheGet(mid);
    c[qid] = answer;
    store('gc_cache_' + mid, c);
  }
  var DRAFT_PREFIX = 'gc_draft_';
  function draftKey(mid, qid) { return DRAFT_PREFIX + mid + '|' + qid; }

  var pending = PREVIEW ? {} : (api.lsGet('gc_pending', {}) || {});
  var uploads = []; // in-memory upload queue (best-effort copy in localStorage)
  var localSrc = {}; // mediaId or localId -> object URL / data URL for this visit
  var flushing = false, flushAgain = false, flushPromise = Promise.resolve(), lastError = null;
  var pageHiding = false;
  // Answers the server turned down for good (too long, topic closed...): key -> gentle note for Gordon.
  var problems = PREVIEW ? {} : (api.lsGet('gc_problems', {}) || {});

  function persistPending() { store('gc_pending', pending); }
  function persistProblems() { store('gc_problems', problems); }
  function setProblem(key, note) { problems[key] = note; persistProblems(); }
  function clearProblem(key) { if (problems[key]) { delete problems[key]; persistProblems(); } }
  function persistUploads() {
    if (PREVIEW) return true;
    var ok = api.lsSet('gc_uploads', uploads.map(function (u) {
      return { localId: u.localId, uploadId: u.uploadId, moduleId: u.moduleId, questionId: u.questionId, kind: u.kind,
        mimeType: u.mimeType, base64: u.base64, durationSec: u.durationSec };
    }));
    if (!ok && uploads.length) storageFull = true; // too big for this device's storage: in memory only
    uploads.forEach(function (u) { u.storedLocally = ok; });
    return ok;
  }
  (function restoreUploads() {
    if (PREVIEW) return;
    var saved = api.lsGet('gc_uploads', []) || [];
    saved.forEach(function (u) {
      u.storedLocally = true;
      u.uploadId = u.uploadId || u.localId;
      if (u.base64) localSrc[u.localId] = 'data:' + u.mimeType + ';base64,' + u.base64;
      uploads.push(u);
    });
  })();

  function newLocalId() { return 'local-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }

  function answerTooLong(a) { return JSON.stringify(a || {}).length > MAX_ANSWER_CHARS; }

  // Gentle words for Gordon. Raw server messages are never shown to him.
  var TOPIC_CLOSED = 'This topic isn’t open right now. Tap Home to see what’s ready.';
  function isTopicGone(err) { return /module not found|topic was not found|question not found/i.test((err && err.message) || ''); }
  function problemNote(err, what) {
    var msg = (err && err.message) || '';
    if (/too long/i.test(msg)) return 'This answer is too long to save in one go. Please make it a little shorter, or carry on in the next question.';
    if (/too big/i.test(msg)) return 'That ' + (what || 'file') + ' was too big to send. Please try a shorter one.';
    if (/could not be read|no file/i.test(msg)) return 'That ' + (what || 'file') + ' couldn’t be sent. Please try again.';
    if (isTopicGone(err)) return 'This couldn’t be saved because the topic isn’t open right now. Your words are kept on this device.';
    return 'This couldn’t be saved. Your words are kept on this device, and Jasper can help.';
  }

  function cleanForSend(a) {
    var out = clone(a) || {};
    if (out.media) {
      out.media = out.media.filter(function (m) { return m && m.mediaId; }).map(function (m) {
        var o = { mediaId: m.mediaId, kind: m.kind, url: m.url };
        if (m.transcript != null) o.transcript = m.transcript;
        if (m.durationSec != null) o.durationSec = m.durationSec;
        return o;
      });
      if (!out.media.length) delete out.media;
    }
    Object.keys(out).forEach(function (key) {
      if (out[key] === '' || out[key] == null) delete out[key];
    });
    return out;
  }

  function queueSave(mid, qid, answer) {
    var a = clone(answer) || {};
    a.updatedAt = nowIso();
    var key = mid + '|' + qid;
    var mod = state.mods[mid];
    if (mod) mod.answers[qid] = a;
    if (PREVIEW) { setStatus('preview'); return Promise.resolve(); }
    cacheSet(mid, qid, a);
    api.lsDel(draftKey(mid, qid));
    var send = cleanForSend(a);
    if (answerTooLong(send)) {
      // The server would refuse it: keep it on this device and say so, without blocking other saves.
      delete pending[key];
      persistPending();
      setProblem(key, problemNote({ message: 'too long' }));
      showProblem();
      updateStatusFromQueue(false);
      return Promise.resolve();
    }
    pending[key] = { moduleId: mid, questionId: qid, answer: send };
    persistPending();
    setStatus('saving');
    return flush();
  }

  function isQueueEmpty() { return !Object.keys(pending).length && !uploads.length; }

  function flush() {
    if (flushing) { flushAgain = true; return flushPromise; }
    flushing = true;
    var keys = Object.keys(pending);
    var failed = false;
    var chain = Promise.resolve();
    var opts = pageHiding ? { keepalive: true } : null;
    keys.forEach(function (key) {
      chain = chain.then(function () {
        if (failed || !pending[key]) return;
        var item = pending[key];
        var sameItem = function () { return pending[key] && pending[key].answer.updatedAt === item.answer.updatedAt; };
        return api.saveAnswer(item.moduleId, item.questionId, item.answer, opts).then(function () {
          if (sameItem()) { delete pending[key]; persistPending(); clearProblem(key); showProblem(); }
        }, function (err) {
          if (err && err.permanent) {
            // Sending it again won't help: drop it from the queue (it stays on this device) and keep going.
            if (sameItem()) { delete pending[key]; persistPending(); }
            setProblem(key, problemNote(err));
            showProblem();
          } else { failed = true; lastError = err; }
        });
      });
    });
    flushPromise = chain.then(function () {
      flushing = false;
      if (flushAgain) { flushAgain = false; return flush(); }
      updateStatusFromQueue(failed);
    });
    return flushPromise;
  }

  // Waits (up to a few seconds) for answers still being sent, e.g. before showing the home counts.
  function waitForSaves(maxMs) {
    if (PREVIEW || !Object.keys(pending).length) return Promise.resolve();
    return Promise.race([flush(), new Promise(function (r) { setTimeout(r, maxMs); })]);
  }

  // Typed words not yet saved (e.g. the page was closed before Next): send them now.
  function sendLeftoverDrafts() {
    if (PREVIEW) return;
    var keys = [];
    try {
      for (var i = 0; i < window.localStorage.length; i++) {
        var lk = window.localStorage.key(i);
        if (lk && lk.indexOf(DRAFT_PREFIX) === 0) keys.push(lk);
      }
    } catch (e) { return; }
    keys.forEach(function (lk) {
      var parts = lk.slice(DRAFT_PREFIX.length).split('|');
      var mid = parts[0], qid = parts.slice(1).join('|');
      var d = api.lsGet(lk, null);
      if (!mid || !qid || !d || typeof d !== 'object') { api.lsDel(lk); return; }
      if (state.q && state.mid === mid && state.q.id === qid) return; // on screen: saved as he goes
      var have = cacheGet(mid)[qid];
      if (have && have.updatedAt && d.updatedAt && have.updatedAt >= d.updatedAt) { api.lsDel(lk); return; }
      if (api.hasContent(d)) delete d.skipped;
      queueSave(mid, qid, d);
    });
  }

  function updateStatusFromQueue(failed) {
    if (isQueueEmpty()) {
      storageFull = false; // the server has everything now
      var hasProblem = state.q && problems[state.mid + '|' + state.q.id];
      setStatus((state.q && state.dirty) || hasProblem ? '' : 'saved');
    } else if (failed || uploads.some(function (u) { return u.failed; })) setStatus('offline');
    else if (state.status === 'saving') setStatus('saving');
  }

  function retryAll() {
    if (PREVIEW) return;
    uploads.forEach(function (u) { if (!u.busy) processUpload(u); });
    if (Object.keys(pending).length) flush();
  }
  window.addEventListener('online', retryAll);
  setInterval(function () { if (!isQueueEmpty()) retryAll(); }, 20000);

  /* ---------------- Uploads (audio + photos) ---------------- */

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).split(',')[1] || ''); };
      r.onerror = function () { reject(r.error); };
      r.readAsDataURL(blob);
    });
  }

  function enqueueUpload(u) {
    if (PREVIEW) {
      // Preview: keep it on screen for this visit only; nothing goes to the server.
      applyUpload(u, { mediaId: 'preview-' + u.localId, url: '', transcript: '' });
      return;
    }
    u.uploadId = u.uploadId || u.localId; // lets the server spot a retry of an upload it already has
    uploads.push(u);
    persistUploads();
    processUpload(u);
  }

  function processUpload(u) {
    if (u.busy) return;
    u.busy = true;
    u.failed = false;
    setStatus('saving');
    refreshUploadUi();
    api.uploadMedia(u).then(function (res) {
      u.busy = false;
      uploads = uploads.filter(function (x) { return x !== u; });
      persistUploads();
      applyUpload(u, res);
    }, function (err) {
      u.busy = false;
      if (err && err.permanent) {
        // The server won't take this one: stop trying, tell Gordon gently, and let the rest carry on.
        uploads = uploads.filter(function (x) { return x !== u; });
        persistUploads();
        dropPlaceholder(u);
        setProblem(u.moduleId + '|' + u.questionId, problemNote(err, u.kind === 'photo' ? 'photo' : 'recording'));
        showProblem();
        refreshUploadUi();
        updateStatusFromQueue(false);
        return;
      }
      u.failed = true;
      lastError = err;
      setStatus('offline');
      refreshUploadUi();
    });
  }

  // Removes the "sending…" placeholder of an upload that will never arrive.
  function dropPlaceholder(u) {
    var keep = function (m) { return m.localId !== u.localId; };
    if (state.q && state.mid === u.moduleId && state.q.id === u.questionId && state.draft) {
      state.draft.media = (state.draft.media || []).filter(keep);
    }
    var c = cacheGet(u.moduleId)[u.questionId];
    if (c && c.media) { c.media = c.media.filter(keep); cacheSet(u.moduleId, u.questionId, c); }
    var mod = state.mods[u.moduleId];
    if (mod && mod.answers[u.questionId] && mod.answers[u.questionId].media) {
      mod.answers[u.questionId].media = mod.answers[u.questionId].media.filter(keep);
    }
  }

  function applyUpload(u, res) {
    var media = { mediaId: res.mediaId, kind: u.kind, url: res.url };
    if (u.kind === 'audio') {
      media.transcript = res.transcript || '';
      media.durationSec = u.durationSec;
    }
    if (localSrc[u.localId]) localSrc[res.mediaId] = localSrc[u.localId];
    var onScreen = state.q && state.mid === u.moduleId && state.q.id === u.questionId;
    var a;
    if (onScreen) a = state.draft;
    else {
      var mod = state.mods[u.moduleId];
      a = clone((mod && mod.answers[u.questionId]) || cacheGet(u.moduleId)[u.questionId]) || {};
    }
    a.media = a.media || [];
    var idx = -1, already = false;
    a.media.forEach(function (m, i) { if (m.localId === u.localId) idx = i; if (m.mediaId && m.mediaId === media.mediaId) already = true; });
    if (already) {
      // The server already had this one (a retried upload): just drop the placeholder.
      if (idx >= 0) a.media.splice(idx, 1);
      queueSave(u.moduleId, u.questionId, a);
      if (onScreen) { state.dirty = false; renderAnswerArea(); }
      return;
    }
    if (idx >= 0) a.media[idx] = media; else a.media.push(media);
    if (u.kind === 'audio' && media.transcript) {
      a.text = a.text && a.text.trim() ? a.text.replace(/\s+$/, '') + '\n\n' + media.transcript : media.transcript;
    }
    if (u.kind === 'audio' && !media.transcript) u.noTranscript = true;
    if (onScreen && state.q['private'] && a['private'] == null) a['private'] = true;
    queueSave(u.moduleId, u.questionId, a);
    if (onScreen) {
      state.dirty = false;
      state.lastNoTranscript = u.kind === 'audio' && !media.transcript;
      renderAnswerArea();
    }
  }

  // Adds a "sending…" item to the right question, whether or not it is still on screen.
  function addPlaceholder(mid, qid, item, replaceAudio) {
    var onScreen = state.q && state.mid === mid && state.q.id === qid;
    var mod = state.mods[mid];
    var target = onScreen ? state.draft : (clone((mod && mod.answers[qid]) || cacheGet(mid)[qid]) || {});
    target.media = target.media || [];
    if (replaceAudio) {
      target.media = target.media.filter(function (m) { return m.kind !== 'audio'; });
      target.text = '';
    }
    target.media.push(item);
    if (onScreen) { markDirty(); renderAnswerArea(); }
    else {
      cacheSet(mid, qid, target);
      if (mod) mod.answers[qid] = target;
    }
  }

  function uploadsFor(mid, qid) {
    return uploads.filter(function (u) { return u.moduleId === mid && u.questionId === qid; });
  }

  /* ---------------- Save status line ---------------- */

  var statusNode = null;
  var statusTimer = null;
  function setStatus(kind) {
    state.status = kind;
    if (!statusNode) return;
    clearTimeout(statusTimer);
    statusNode.className = 'save-status is-' + kind;
    var keepOpen = storageFull ? ' Please keep this page open until it says Saved.' : '';
    if (kind === 'saving') {
      if (keepOpen) statusNode.textContent = 'Saving…' + keepOpen;
      else statusTimer = setTimeout(function () { statusNode.textContent = 'Saving…'; }, 250);
    } else if (kind === 'saved') statusNode.textContent = 'Saved ✓';
    else if (kind === 'offline') statusNode.textContent = 'Not saved yet, we’ll keep trying.' + keepOpen;
    else if (kind === 'preview') statusNode.textContent = 'Preview: answers are not saved';
    else statusNode.textContent = '';
  }

  // The gentle note on a question whose answer the server turned down.
  var problemNode = null;
  function showProblem() {
    if (!problemNode || !state.q) return;
    var note = problems[state.mid + '|' + state.q.id];
    problemNode.textContent = note || '';
    problemNode.hidden = !note;
  }

  /* ---------------- State + routing ---------------- */

  var state = {
    mods: {},      // moduleId -> { module, answers, flat }
    mid: null, idx: -1, q: null, draft: null, dirty: false, status: ''
  };

  function parseHash() {
    var h = (window.location.hash || '').replace(/^#\/?/, '');
    var parts = h.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] === 'm' && parts[1]) {
      if (parts[2] === 'q') return { view: 'question', mid: parts[1], idx: Math.max(0, (parseInt(parts[3], 10) || 1) - 1) };
      if (parts[2] === 'done') return { view: 'done', mid: parts[1] };
      return { view: 'intro', mid: parts[1] };
    }
    return { view: 'home' };
  }
  function go(hash) {
    if (window.location.hash === hash) route();
    else window.location.hash = hash;
  }
  function qHash(mid, idx) { return '#/m/' + encodeURIComponent(mid) + '/q/' + (idx + 1); }

  window.addEventListener('hashchange', route);

  function route() {
    leaveQuestion();
    var r = parseHash();
    window.scrollTo(0, 0);
    if (!api.hasKey()) return renderNoKey();
    if (r.view === 'home') return renderHome();
    loadModule(r.mid).then(function (mod) {
      if (r.view === 'intro') renderIntro(mod);
      else if (r.view === 'done') renderDone(mod);
      else {
        var idx = Math.min(r.idx, mod.flat.length - 1);
        renderQuestion(mod, idx);
      }
    }, function (err) { renderError(err, true); });
  }

  function loadModule(mid) {
    if (state.mods[mid]) return Promise.resolve(state.mods[mid]);
    renderLoading();
    return api.getModule(mid).then(function (res) {
      store('gc_mod_' + mid, res.module);
      return buildMod(res.module, res.answers || {});
    }, function (err) {
      var cached = api.lsGet('gc_mod_' + mid, null);
      if (err.offline && cached) { setStatus('offline'); return buildMod(cached, {}); }
      throw err;
    });
  }

  function buildMod(module, serverAnswers) {
    var local = cacheGet(module.id);
    var answers = {};
    Object.keys(serverAnswers).forEach(function (qid) { answers[qid] = serverAnswers[qid]; });
    Object.keys(local).forEach(function (qid) {
      var s = answers[qid], l = local[qid];
      var isPending = !!pending[module.id + '|' + qid];
      if (!s || isPending || (l.updatedAt && s.updatedAt && l.updatedAt > s.updatedAt)) answers[qid] = l;
    });
    var mod = { module: module, answers: answers, flat: api.allQuestions(module) };
    state.mods[module.id] = mod;
    return mod;
  }

  /* ---------------- Shell pieces ---------------- */

  function clear() {
    root.innerHTML = '';
    statusNode = null;
  }
  function focusHeading() {
    var h = root.querySelector('h1');
    if (h) { h.setAttribute('tabindex', '-1'); try { h.focus({ preventScroll: true }); } catch (e) { h.focus(); } }
  }
  function topbar(showHome, title) {
    return el('div', { className: 'topbar' }, [
      showHome ? el('a', { className: 'home-link', href: '#/', 'aria-label': 'Back to the home screen' }, ['‹ Home']) : el('span', { className: 'brand', text: 'Gordon’s Corner' }),
      title ? el('span', { className: 'topbar-title', text: title }) : null
    ]);
  }

  function renderLoading() {
    clear();
    root.appendChild(el('div', { className: 'screen center' }, [
      el('p', { className: 'loading', role: 'status', text: 'Just a moment…' })
    ]));
  }

  function renderNoKey() {
    clear();
    root.appendChild(el('div', { className: 'screen center' }, [
      el('h1', { className: 'title', text: 'G’day' }),
      el('p', { className: 'lead', text: 'This link isn’t quite right. Please open the link Jasper sent you, or ask him to send it again.' })
    ]));
  }

  function renderError(err, offerHome) {
    if (err && err.notAllowed) return renderNoKey();
    clear();
    var offline = err && err.offline;
    var gone = isTopicGone(err);
    root.appendChild(el('div', { className: 'screen center' }, [
      el('h1', { className: 'title', text: offline ? 'No internet just now' : (gone ? 'Not open just now' : 'Sorry, something went wrong') }),
      el('p', { className: 'lead', text: offline
        ? 'It looks like this device isn’t connected. Check the Wi-Fi, then try again.'
        : (gone ? TOPIC_CLOSED : 'Please try again in a moment.') }),
      el('div', { className: 'stack' }, [
        el('button', { className: 'btn btn-primary', type: 'button', onclick: function () { route(); }, text: 'Try again' }),
        offerHome ? el('a', { className: 'btn btn-secondary', href: '#/', text: 'Back to home' }) : null
      ])
    ]));
    focusHeading();
  }

  /* ---------------- Home ---------------- */

  function renderHome() {
    renderLoading();
    state.mods = {};
    // Materials load alongside the topics but never hold them up: the questions show as soon as they're here, and
    // "Have a look" slots in above them whenever the materials arrive (however late). If they fail, or an older
    // back end doesn't know them yet, the section just isn't shown.
    var materials = loadMaterials();
    // Let answers that are still on their way arrive first, so the counts are right.
    waitForSaves(5000).then(function () { return api.listModules(); }).then(function (res) {
      clear();
      var mods = res.modules || [];
      var hour = new Date().getHours();
      var hello = hour < 12 ? 'Good morning, Gordon' : (hour < 17 ? 'G’day, Gordon' : 'Good evening, Gordon');
      var list = el('div', { className: 'cards' });
      mods.forEach(function (m) { list.appendChild(moduleCard(m)); });
      var slot = el('div', { className: 'look-slot' });
      var qHeading = el('h2', { className: 'home-heading home-heading-q', id: 'questions-heading', tabindex: '-1', hidden: true,
        text: 'Questions for you' });
      var lead = el('p', { className: 'lead', text: 'Pick a topic below. Everything saves as you go, so you can stop any time and come back later.' });
      var screen = el('div', { className: 'screen' }, [
        topbar(false),
        el('h1', { className: 'title', text: hello }),
        slot,
        qHeading,
        lead,
        mods.length ? list : el('p', { className: 'card-empty', text: 'Nothing to answer just now. Jasper will let you know when there’s something new.' }),
        statusNode = el('p', { className: 'save-status', role: 'status', 'aria-live': 'polite' })
      ]);
      root.appendChild(screen);
      if (!isQueueEmpty()) { setStatus('saving'); retryAll(); }
      sendUnsentOpens();
      focusHeading();
      materials.then(function (mats) {
        if (!screen.parentNode || slot.firstChild) return; // he has moved on to another screen
        var look = materialsSection(mats, mods, qHeading);
        if (!look) return;
        slot.appendChild(look);
        qHeading.hidden = false;
      });
    }, function (err) { renderError(err, false); });
  }

  /* ---------------- Have a look (materials) ---------------- */

  var MAT_OPENED = 'gc_mat_opened';  // materialId -> when he opened it (so the badge flips at once)
  var MAT_UNSENT = 'gc_mat_unsent';  // opens not yet recorded by the server: tried again next time

  // Never rejects. No time limit: the topics don't wait for it, and a slow answer still shows when it comes.
  function loadMaterials() {
    try {
      return api.materials().then(function (res) { return (res && res.materials) || []; }, function () { return []; });
    } catch (e) { return Promise.resolve([]); }
  }

  function openedLocally(id) { return !!(api.lsGet(MAT_OPENED, {}) || {})[id]; }

  function recordOpen(id) {
    if (api.isAdmin()) return; // Jasper previewing: not counted
    var opened = api.lsGet(MAT_OPENED, {}) || {};
    if (!opened[id]) { opened[id] = nowIso(); store(MAT_OPENED, opened); }
    sendOpen(id);
  }
  var opensInFlight = {};
  function sendOpen(id) {
    var unsent = api.lsGet(MAT_UNSENT, []) || [];
    if (unsent.indexOf(id) < 0) { unsent.push(id); store(MAT_UNSENT, unsent); }
    if (opensInFlight[id]) return;
    opensInFlight[id] = true;
    var done = function () {
      store(MAT_UNSENT, (api.lsGet(MAT_UNSENT, []) || []).filter(function (x) { return x !== id; }));
    };
    try {
      api.openedMaterial(id).then(done, function (err) { if (err && err.permanent) done(); })
        .then(function () { opensInFlight[id] = false; });
    } catch (e) { opensInFlight[id] = false; /* tolerate: tried again next time */ }
  }
  function sendUnsentOpens() {
    if (api.isAdmin()) return;
    (api.lsGet(MAT_UNSENT, []) || []).forEach(function (id) { if (typeof id === 'string') sendOpen(id); });
  }

  // Start here / Everything else are exactly what Gordon sees (live items only). In Jasper's preview, drafts come
  // after them in their own group, so the preview never shows Gordon's layout differently.
  function materialsSection(list, mods, qHeading) {
    var arranged = api.arrangeMaterials(list, { liveOnly: !api.isAdmin() });
    if (!arranged.all.length && !arranged.drafts.length) return null;
    var liveMods = {};
    mods.forEach(function (m) { if (m.status === 'live') liveMods[m.id] = m; });
    var box = el('section', { className: 'look', 'aria-labelledby': 'look-heading' }, [
      el('h2', { className: 'home-heading', id: 'look-heading', text: 'Have a look' }),
      el('p', { className: 'look-lead', text: 'Things Jasper would like you to see. Each one opens on a new page. When you’re done, come back to this one.' }),
      mods.length ? el('button', { type: 'button', className: 'link-btn look-jump', onclick: function () {
        if (!qHeading) return;
        try { qHeading.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { qHeading.scrollIntoView(); }
        try { qHeading.focus({ preventScroll: true }); } catch (e) { qHeading.focus(); }
      }, text: 'Jump to your questions ↓' }) : null
    ]);
    if (arranged.start.length) {
      box.appendChild(el('h3', { className: 'look-sub', text: 'Start here' }));
      var cards = el('div', { className: 'cards' });
      arranged.start.forEach(function (m) { cards.appendChild(materialCard(m, liveMods)); });
      box.appendChild(cards);
    }
    if (arranged.rest.length) {
      if (arranged.start.length) box.appendChild(el('h3', { className: 'look-sub', text: 'Everything else' }));
      box.appendChild(materialList(arranged.rest, liveMods));
    }
    if (arranged.drafts.length) {
      box.appendChild(el('h3', { className: 'look-sub look-sub-drafts', text: 'Drafts (only you can see these)' }));
      box.appendChild(materialList(arranged.drafts, liveMods));
    }
    return box;
  }
  function materialList(items, liveMods) {
    var ul = el('ul', { className: 'mat-list' });
    items.forEach(function (m) { ul.appendChild(materialRow(m, liveMods)); });
    return ul;
  }

  function isOpened(m) { return !!m.opened || openedLocally(m.id); }

  function openedBadge(m, small) {
    var on = isOpened(m);
    return el('span', { className: 'mat-badge' + (on ? ' is-opened' : ' is-new') + (small ? ' mat-badge-small' : ''),
      text: on ? 'Opened ✓' : 'New' });
  }

  // After he taps Open: flip the badge straight away (the page itself opens in a new tab).
  // A second tap on the same item within 2 seconds is ignored (no extra tab, not counted again). Opens are counted
  // from a tap / click / Enter, a middle-click (auxclick) and a long-press or right-click menu (contextmenu), which is
  // how "Open in new tab" starts; together they count once inside the same 2 seconds.
  // A long-press menu he closes again must never block the tap that follows, so only taps block taps.
  var TAP_GUARD_MS = 2000;
  var lastTapAt = {}, lastCountAt = {};
  var within = function (t, now) { return t != null && now >= t && now - t < TAP_GUARD_MS; };
  function wireOpen(link, m, holder, small) {
    var handle = function (e) {
      if (e.type === 'auxclick' && e.button !== 1) return;
      var now = Date.now();
      if (e.type === 'click') {
        if (within(lastTapAt[m.id], now)) { e.preventDefault(); return; } // a quick second tap: no extra tab
        lastTapAt[m.id] = now;
      }
      if (within(lastCountAt[m.id], now)) return; // the same open, already counted
      lastCountAt[m.id] = now;
      if (api.isAdmin()) return; // Jasper previewing: not counted
      recordOpen(m.id);
      var old = holder.querySelector('.mat-badge');
      if (old) old.parentNode.replaceChild(openedBadge(m, small), old);
      if (link.relabel) link.relabel();
    };
    link.addEventListener('click', handle);
    link.addEventListener('auxclick', handle);
    link.addEventListener('contextmenu', handle);
    return link;
  }

  function relatedLink(m, liveMods, extraClass) {
    var related = m.relatedModule && liveMods[m.relatedModule];
    if (!related) return null;
    return el('a', { className: 'btn btn-secondary' + (extraClass ? ' ' + extraClass : ''), href: '#/m/' + encodeURIComponent(related.id),
      'aria-label': 'Then tell us what you think: ' + related.title, text: 'Then tell us what you think' });
  }

  function draftTag(m) {
    return m.status && m.status !== 'live' ? el('span', { className: 'tag tag-mat', text: 'Draft' }) : null;
  }

  function materialCard(m, liveMods) {
    var card = el('article', { className: 'card mat-card' });
    card.appendChild(el('div', { className: 'card-head' }, [
      el('h4', { className: 'card-title', text: m.title }),
      el('span', { className: 'mat-tags' }, [draftTag(m), openedBadge(m, false)])
    ]));
    if (m.note) card.appendChild(el('p', { className: 'mat-note', text: m.note }));
    card.appendChild(el('div', { className: 'stack' }, [
      wireOpen(el('a', { className: 'btn btn-primary', href: m.url, target: '_blank', rel: 'noopener noreferrer',
        'aria-label': 'Open ' + m.title + ' (opens on a new page)', text: 'Open' }), m, card, false),
      relatedLink(m, liveMods)
    ]));
    return card;
  }

  // The row's spoken name reads e.g. "Logo ideas. Three options. New. Added 5 Dec. Opens on a new page."
  function rowLabel(m) {
    var added = api.fmtAdded(m.added);
    return [m.title, m.note, m.status && m.status !== 'live' ? 'Draft' : '', isOpened(m) ? 'Opened' : 'New',
      added ? 'Added ' + added : '', 'Opens on a new page'].filter(Boolean)
      .map(function (x) { return String(x).replace(/[.\s]+$/, ''); }).join('. ') + '.';
  }
  function materialRow(m, liveMods) {
    var added = api.fmtAdded(m.added);
    var li = el('li', { className: 'mat-item' });
    var link = el('a', { className: 'mat-row', href: m.url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': rowLabel(m) }, [
      el('span', { className: 'mat-row-main' }, [
        el('span', { className: 'mat-row-title', text: m.title }),
        m.note ? el('span', { className: 'mat-row-note', text: m.note }) : null
      ]),
      el('span', { className: 'mat-row-side' }, [
        draftTag(m),
        openedBadge(m, true),
        added ? el('span', { className: 'mat-row-date', text: added }) : null
      ])
    ]);
    link.relabel = function () { link.setAttribute('aria-label', rowLabel(m)); };
    li.appendChild(wireOpen(link, m, li, true));
    var then = relatedLink(m, liveMods, 'mat-row-then');
    if (then) li.appendChild(el('div', { className: 'mat-row-then-wrap' }, [then]));
    return li;
  }

  function moduleCard(m) {
    var total = m.questionCount || 0;
    var done = Math.min(total, m.answeredCount || 0);
    var pct = total ? Math.round(done / total * 100) : 0;
    var pos = api.lsGet('gc_pos_' + m.id, null);
    var label = done === 0 && pos == null ? 'Start' : (done >= total ? 'See my answers' : 'Carry on');
    return el('a', { className: 'card', href: '#/m/' + encodeURIComponent(m.id),
      'aria-label': m.title + '. ' + done + ' of ' + total + ' answered. ' + label }, [
      el('div', { className: 'card-head' }, [
        el('h2', { className: 'card-title', text: m.title }),
        m.status && m.status !== 'live' ? el('span', { className: 'tag', text: m.status === 'draft' ? 'Draft' : 'Closed' }) : null
      ]),
      el('div', { className: 'progress', 'aria-hidden': 'true' }, [el('div', { className: 'progress-fill', style: 'width:' + pct + '%' })]),
      el('div', { className: 'card-foot' }, [
        el('span', { className: 'card-count', text: done >= total && total ? 'All ' + total + ' answered ✓' : done + ' of ' + total + ' answered' }),
        el('span', { className: 'card-cta', text: label + ' ›' })
      ])
    ]);
  }

  /* ---------------- Intro ---------------- */

  function firstOpenIndex(mod) {
    for (var i = 0; i < mod.flat.length; i++) {
      var a = mod.answers[mod.flat[i].q.id];
      if (!api.hasContent(a) && !(a && a.skipped)) return i;
    }
    return 0;
  }

  function renderIntro(mod) {
    clear();
    var m = mod.module;
    var pos = api.lsGet('gc_pos_' + m.id, null);
    var answered = mod.flat.filter(function (x) { return api.hasContent(mod.answers[x.q.id]); }).length;
    var started = pos != null || answered > 0;
    var resumeIdx = pos != null ? Math.min(pos, mod.flat.length - 1) : firstOpenIndex(mod);
    root.appendChild(el('div', { className: 'screen' }, [
      topbar(true),
      el('p', { className: 'eyebrow', text: mod.flat.length + ' questions' + (answered ? ', ' + answered + ' answered so far' : '') }),
      el('h1', { className: 'title', text: m.title }),
      el('p', { className: 'intro-text', text: m.intro || '' }),
      el('div', { className: 'stack' }, [
        el('a', { className: 'btn btn-primary', href: qHash(m.id, started ? resumeIdx : 0),
          text: started ? 'Carry on where I left off' : 'Let’s start' }),
        started ? el('a', { className: 'btn btn-secondary', href: qHash(m.id, 0), text: 'Start from the first question' }) : null
      ])
    ]));
    focusHeading();
  }

  /* ---------------- Question screen ---------------- */

  var answerArea = null;
  var rerendering = false;

  function leaveQuestion() {
    if (rec && (rec.mr || rec.starting)) stopRecording();
    stopPlayback();
    if (state.q && state.dirty) commit();
    state.q = null;
    state.draft = null;
    state.dirty = false;
    answerArea = null;
    problemNode = null;
  }

  var autoSaveTimer = null;
  function commit() {
    clearTimeout(autoSaveTimer);
    if (!state.q) return;
    var d = state.draft;
    if (state.q['private'] && d['private'] == null) d['private'] = true;
    if (api.hasContent(d)) delete d.skipped;
    queueSave(state.mid, state.q.id, d);
    state.dirty = false;
  }

  function markDirty() {
    state.dirty = true;
    var d = clone(state.draft);
    d.updatedAt = nowIso();
    store(draftKey(state.mid, state.q.id), d);
    if (state.status === 'saved') setStatus('');
  }

  // Typing: keep a local draft on every key, and send it after a short pause (not only on Next).
  function typed() {
    markDirty();
    clearTimeout(autoSaveTimer);
    var mid = state.mid, qid = state.q.id;
    autoSaveTimer = setTimeout(function () {
      if (state.q && state.mid === mid && state.q.id === qid && state.dirty) commit();
    }, AUTOSAVE_MS);
  }
  function saveIfDirty() { if (state.q && state.dirty) commit(); }

  // Page hidden or closing (tab switch, iPhone auto-lock): keep the recording and send what's typed.
  function onPageHide() {
    pageHiding = true;
    if (rec && (rec.mr || rec.starting)) stopRecording();
    saveIfDirty();
    if (Object.keys(pending).length) flush();
    setTimeout(function () { pageHiding = false; }, 1000);
  }
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') onPageHide(); });

  function renderQuestion(mod, idx) {
    clear();
    var m = mod.module;
    var item = mod.flat[idx];
    var q = item.q;
    state.mid = m.id; state.idx = idx; state.q = q; state.lastNoTranscript = false; state.lastSilent = false; state.micProblem = null;
    state.shortClip = false; state.focusText = false;
    store('gc_pos_' + m.id, idx);

    var saved = mod.answers[q.id];
    var draft = api.lsGet(draftKey(m.id, q.id), null);
    if (draft && (!saved || !saved.updatedAt || draft.updatedAt > saved.updatedAt)) {
      state.draft = draft; state.dirty = true;
    } else {
      state.draft = clone(saved) || {};
      state.dirty = false;
    }
    // "Sending…" items whose upload is no longer queued (e.g. lost with a closed page) would spin for ever.
    if (state.draft.media) {
      state.draft.media = state.draft.media.filter(function (x) {
        return !x.pending || uploads.some(function (u) { return u.localId === x.localId; });
      });
    }
    // Recordings still uploading from an earlier visit show as pending.
    uploadsFor(m.id, q.id).forEach(function (u) {
      state.draft.media = state.draft.media || [];
      if (!state.draft.media.some(function (x) { return x.localId === u.localId; })) {
        state.draft.media.push({ localId: u.localId, kind: u.kind, durationSec: u.durationSec, pending: true });
      }
    });

    var total = mod.flat.length;
    var pct = Math.round((idx + 1) / total * 100);
    var isLast = idx === total - 1;

    answerArea = el('div', { className: 'answer-area' });

    var screen = el('div', { className: 'screen question-screen' }, [
      topbar(true, m.title),
      el('div', { className: 'q-progress' }, [
        el('span', { className: 'q-count', text: 'Question ' + (idx + 1) + ' of ' + total }),
        el('div', { className: 'progress', role: 'progressbar', 'aria-label': 'Progress through ' + m.title,
          'aria-valuemin': '0', 'aria-valuemax': String(total), 'aria-valuenow': String(idx + 1) }, [
          el('div', { className: 'progress-fill', style: 'width:' + pct + '%' })
        ])
      ]),
      el('p', { className: 'eyebrow', text: item.section.title }),
      item.section.note ? el('p', { className: 'section-note', text: item.section.note }) : null,
      el('h1', { className: 'prompt', text: q.prompt }),
      q.help ? el('p', { className: 'help', text: q.help }) : null,
      saved && saved.skipped && !api.hasContent(saved) ? el('p', { className: 'skipped-note', text: 'You skipped this one earlier. You can answer it now if you like, or just tap Next.' }) : null,
      problemNode = el('p', { className: 'warn-box', id: 'problem-note', role: 'status', hidden: true }),
      answerArea,
      q['private'] ? privateSwitch() : null,
      statusNode = el('p', { className: 'save-status', role: 'status', 'aria-live': 'polite' }),
      el('div', { className: 'nav' }, [
        el('button', { className: 'btn btn-secondary', type: 'button', 'aria-label': idx === 0 ? 'Back to the introduction' : 'Back to the previous question',
          onclick: function () { go(idx === 0 ? '#/m/' + encodeURIComponent(m.id) : qHash(m.id, idx - 1)); }, text: '‹ Back' }),
        el('button', { className: 'btn btn-primary', type: 'button', id: 'next-btn',
          'aria-label': isLast ? 'Finish this topic' : 'Save and go to the next question',
          onclick: function () { next(mod, idx); }, text: isLast ? 'Finish' : 'Next ›' })
      ]),
      el('button', { className: 'link-btn skip', type: 'button', onclick: function () { skip(mod, idx); }, text: 'Skip for now' })
    ]);
    root.appendChild(screen);
    renderAnswerArea();
    showProblem();
    if (PREVIEW) setStatus('preview');
    else if (state.status === 'offline' || !isQueueEmpty()) setStatus(state.status === 'offline' ? 'offline' : 'saving');
    else if (state.status === 'saved') setStatus('saved');
    focusHeading();
  }

  function next(mod, idx) {
    if (rec && (rec.mr || rec.starting)) stopRecording();
    var last = idx >= mod.flat.length - 1;
    go(last ? '#/m/' + encodeURIComponent(mod.module.id) + '/done' : qHash(mod.module.id, idx + 1));
  }

  function skip(mod, idx) {
    if (rec && (rec.mr || rec.starting)) stopRecording();
    if (!api.hasContent(state.draft) && !uploadsFor(state.mid, state.q.id).length) {
      var a = { skipped: true };
      if (state.q['private']) a['private'] = state.draft['private'] == null ? true : state.draft['private'];
      queueSave(state.mid, state.q.id, a);
      state.dirty = false;
    }
    next(mod, idx);
  }

  function privateSwitch() {
    var on = state.draft['private'] == null ? true : !!state.draft['private'];
    var btn = el('button', { className: 'switch', type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false',
      id: 'private-switch', 'aria-labelledby': 'private-label' }, [el('span', { className: 'switch-knob', 'aria-hidden': 'true' })]);
    btn.addEventListener('click', function () {
      var cur = btn.getAttribute('aria-checked') === 'true';
      btn.setAttribute('aria-checked', cur ? 'false' : 'true');
      state.draft['private'] = !cur;
      if (api.hasContent(state.draft) || state.draft.skipped) commit(); else markDirty();
    });
    return el('div', { className: 'private-row' }, [
      el('label', { className: 'private-label', id: 'private-label', 'for': 'private-switch', text: 'Keep this just between us (not for the brand)' }),
      btn
    ]);
  }

  function renderAnswerArea() {
    if (!answerArea || !state.q) return;
    var q = state.q;
    var active = document.activeElement;
    var focusId = active && active.id && answerArea.contains(active) ? active.id : null;
    rerendering = true; // removing a focused box fires blur in some browsers: that is not Gordon leaving it
    answerArea.innerHTML = '';
    rerendering = false;
    var t = q.type;
    if (t === 'talk') answerArea.appendChild(talkUi());
    else if (t === 'text') answerArea.appendChild(textUi(false));
    else if (t === 'longtext') answerArea.appendChild(textUi(true));
    else if (t === 'single' || t === 'multi') answerArea.appendChild(choiceUi(q, t === 'multi'));
    else if (t === 'rating') answerArea.appendChild(ratingUi(q));
    else if (t === 'photo') answerArea.appendChild(photoUi());
    else if (t === 'react') answerArea.appendChild(reactUi(q));
    else answerArea.appendChild(textUi(true));
    if (state.focusText && !(rec && rec.qid === q.id)) {
      // Just stopped a recording: move to the words box (the stop button has gone).
      state.focusText = false;
      focusId = 'answer-text';
    }
    if (focusId) { var f = document.getElementById(focusId); if (f) f.focus(); }
  }

  /* ----- text ----- */

  // Wires a text box: local draft on every key, sent after a pause or when he leaves the box; gentle note at the limit.
  function wireText(input, onValue) {
    var note = el('p', { className: 'rec-warning', role: 'status' });
    function check() {
      var full = input.value.length >= MAX_TEXT_CHARS || answerTooLong(cleanForSend(state.draft));
      note.textContent = full ? 'That’s as much as one answer can hold. Please carry on in the next question.' : '';
    }
    input.setAttribute('maxlength', String(MAX_TEXT_CHARS));
    input.addEventListener('input', function () { onValue(input.value); typed(); check(); });
    input.addEventListener('blur', function () { if (!rerendering) saveIfDirty(); });
    check();
    return note;
  }

  function textUi(long, label) {
    var id = 'answer-text';
    var input = el(long ? 'textarea' : 'input', {
      id: id, className: long ? 'field field-long' : 'field', value: state.draft.text || '',
      rows: long ? '6' : null, type: long ? null : 'text', autocomplete: 'off',
      'aria-label': label || 'Your answer'
    });
    var note = wireText(input, function (v) { state.draft.text = v; });
    if (!long) input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('next-btn').click(); } });
    return el('div', { className: 'field-wrap' }, [
      label ? el('label', { className: 'field-label', 'for': id, text: label }) : null,
      input, note,
      el('p', { className: 'tip', text: 'Tip: you can tap the microphone on your keyboard to speak instead of typing.' })
    ]);
  }

  /* ----- single / multi ----- */

  function choiceUi(q, multi) {
    var d = state.draft;
    d.choices = d.choices || [];
    var name = 'opt-' + q.id;
    var group = el('div', { className: 'options', role: multi ? 'group' : 'radiogroup', 'aria-label': q.prompt });
    var opts = (q.options || []).slice();
    var otherLabel = 'Other';
    opts.forEach(function (o, i) { group.appendChild(optionRow(name, i, o, multi, d.choices.indexOf(o) >= 0)); });
    var otherInput = null;
    if (q.other) {
      var otherChecked = d.choices.indexOf(otherLabel) >= 0 || !!(d.other && d.other.trim());
      group.appendChild(optionRow(name, 'other', otherLabel, multi, otherChecked));
      otherInput = el('input', { id: 'other-text', className: 'field other-field', type: 'text', value: d.other || '',
        placeholder: 'Tell us what else', 'aria-label': 'Other: tell us what else' });
      otherInput.setAttribute('maxlength', '2000');
      otherInput.addEventListener('input', function () {
        d.other = otherInput.value;
        var box = document.getElementById(name + '-other');
        if (otherInput.value.trim() && box && !box.checked) { box.checked = true; syncChoices(); }
        typed();
      });
      otherInput.addEventListener('blur', function () { if (!rerendering) saveIfDirty(); });
      group.appendChild(otherInput);
    }
    function syncChoices() {
      var picked = [];
      opts.forEach(function (o, i) { if (document.getElementById(name + '-' + i).checked) picked.push(o); });
      var ob = q.other ? document.getElementById(name + '-other') : null;
      if (ob && ob.checked) picked.push(otherLabel);
      d.choices = picked;
      // Unticking Other clears its words too, so it stays unticked when he comes back.
      if (ob && !ob.checked && (d.other || (otherInput && otherInput.value))) {
        d.other = '';
        if (otherInput) otherInput.value = '';
      }
      Array.prototype.forEach.call(group.querySelectorAll('.option'), function (lab) {
        lab.classList.toggle('is-on', lab.querySelector('input').checked);
      });
    }
    group.addEventListener('change', function (e) {
      syncChoices();
      if (e.target && e.target.id === name + '-other' && e.target.checked && otherInput) otherInput.focus();
      commit(); // choices save on change
    });
    return el('div', {}, [multi ? el('p', { className: 'tip tip-top', text: 'Tick as many as you like.' }) : null, group]);
  }

  function optionRow(name, i, label, multi, checked) {
    var id = name + '-' + i;
    var input = el('input', { type: multi ? 'checkbox' : 'radio', name: name, id: id, value: label, checked: checked });
    return el('label', { className: 'option' + (checked ? ' is-on' : ''), 'for': id }, [
      input,
      el('span', { className: 'option-mark', 'aria-hidden': 'true' }),
      el('span', { className: 'option-text', text: label })
    ]);
  }

  /* ----- rating ----- */

  function ratingUi(q) {
    var d = state.draft;
    var labels = q.labels || ['Not for me', 'Love it'];
    var name = 'rate-' + q.id;
    var row = el('div', { className: 'rating', role: 'radiogroup', 'aria-label': q.prompt });
    for (var i = 1; i <= 5; i++) {
      var id = name + '-' + i;
      var aria = i + ' out of 5' + (i === 1 ? ', ' + labels[0] : '') + (i === 5 ? ', ' + labels[labels.length - 1] : '');
      row.appendChild(el('label', { className: 'rate' + (d.rating === i ? ' is-on' : ''), 'for': id }, [
        el('input', { type: 'radio', name: name, id: id, value: String(i), checked: d.rating === i, 'aria-label': aria }),
        el('span', { text: String(i), 'aria-hidden': 'true' })
      ]));
    }
    row.addEventListener('change', function (e) {
      d.rating = parseInt(e.target.value, 10);
      Array.prototype.forEach.call(row.querySelectorAll('.rate'), function (lab) {
        lab.classList.toggle('is-on', lab.querySelector('input').checked);
      });
      commit();
    });
    return el('div', {}, [row, el('div', { className: 'rating-labels', 'aria-hidden': 'true' }, [
      el('span', { text: labels[0] }), el('span', { text: labels[labels.length - 1] })
    ])]);
  }

  /* ----- photo ----- */

  function resizeImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var max = 1600;
        var w = img.naturalWidth, h = img.naturalHeight;
        var scale = Math.min(1, max / Math.max(w, h));
        var cw = Math.round(w * scale), ch = Math.round(h * scale);
        var canvas = document.createElement('canvas');
        canvas.width = cw; canvas.height = ch;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('That file doesn’t look like a photo.')); };
      img.src = url;
    });
  }

  function photoUi() {
    var d = state.draft;
    d.media = d.media || [];
    var photos = d.media.filter(function (m) { return m.kind === 'photo'; });
    var input = el('input', { type: 'file', accept: 'image/*', multiple: true, id: 'photo-input', className: 'visually-hidden', tabindex: '-1', 'aria-hidden': 'true' });
    var msg = el('p', { className: 'help', role: 'status' });
    input.addEventListener('change', function () {
      var files = Array.prototype.slice.call(input.files || []);
      input.value = '';
      // Remember which question these photos belong to now: resizing takes a moment, and Gordon may move on.
      var mid = state.mid, qid = state.q.id;
      var chain = Promise.resolve();
      files.forEach(function (file) {
        chain = chain.then(function () { return resizeImage(file); }).then(function (dataUrl) {
          var localId = newLocalId();
          localSrc[localId] = dataUrl;
          addPlaceholder(mid, qid, { localId: localId, kind: 'photo', pending: true });
          enqueueUpload({ localId: localId, moduleId: mid, questionId: qid, kind: 'photo',
            mimeType: 'image/jpeg', base64: dataUrl.split(',')[1] });
        }, function (err) { msg.textContent = err.message; });
      });
    });
    var thumbs = el('div', { className: 'thumbs' });
    photos.forEach(function (p, i) {
      var src = localSrc[p.mediaId] || localSrc[p.localId] || api.playableSrc(p);
      var u = p.localId ? uploads.filter(function (x) { return x.localId === p.localId; })[0] : null;
      thumbs.appendChild(el('figure', { className: 'thumb' }, [
        src ? el('img', { src: src, alt: 'Your photo ' + (i + 1) }) : el('div', { className: 'thumb-placeholder', text: 'Photo ' + (i + 1) + ' saved' }),
        p.pending ? el('figcaption', { text: u && u.failed ? 'Not sent yet' : 'Sending…' }) : null,
        !p.pending ? el('button', { type: 'button', className: 'thumb-remove', 'aria-label': 'Remove photo ' + (i + 1),
          onclick: function () {
            state.draft.media = state.draft.media.filter(function (x) { return x !== p; });
            commit(); renderAnswerArea();
          }, text: '×' }) : null
      ]));
    });
    var label = el('label', { className: 'btn btn-big-photo', 'for': 'photo-input', role: 'button', tabindex: '0',
      'aria-label': photos.length ? 'Add another photo' : 'Add a photo' }, [svgIcon('camera'), photos.length ? 'Add another photo' : 'Add a photo']);
    label.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    return el('div', {}, [
      input, label, msg,
      photos.length ? thumbs : null,
      textUi(true, 'Anything to add? (for example, the wine’s name)')
    ]);
  }

  /* ----- react ----- */

  function reactUi(q) {
    var imgs = q.images || (q.image ? [q.image] : []);
    var gallery = el('div', { className: 'react-images' });
    imgs.forEach(function (src, i) {
      gallery.appendChild(el('img', { src: src, alt: 'Picture ' + (i + 1) + ' to react to', loading: 'lazy' }));
    });
    var pick = q.options && q.options.length ? choiceUi(q, false) : ratingUi(q);
    return el('div', {}, [gallery, pick, el('h2', { className: 'sub-prompt', text: 'Why? Tell us a bit more.' }), talkUi()]);
  }

  /* ----- talk ----- */

  var rec = null; // current recording

  function pickMime() {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    var ua = navigator.userAgent;
    var appleWebKit = /AppleWebKit/.test(ua) && !/Chrome|Chromium|Android|Edg\//.test(ua);
    var order = appleWebKit
      ? ['audio/mp4', 'audio/mp4;codecs=mp4a.40.2', 'audio/aac', 'audio/webm;codecs=opus', 'audio/webm']
      : ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    for (var i = 0; i < order.length; i++) if (MediaRecorder.isTypeSupported(order[i])) return order[i];
    return '';
  }

  function startRecording(mode) {
    // Must be called straight from the tap (iPhone Safari needs this).
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      state.micProblem = 'unsupported';
      renderAnswerArea();
      return;
    }
    var mid = state.mid, qid = state.q.id;
    var p;
    try { p = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch (e) { p = Promise.reject(e); }
    state.shortClip = false;
    rec = { starting: true, mode: mode, mid: mid, qid: qid, tappedAt: Date.now() };
    renderAnswerArea();
    p.then(function (stream) {
      if (!rec || rec.mid !== mid || rec.qid !== qid || !state.q || state.q.id !== qid) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        return;
      }
      var mime = pickMime();
      var mr;
      try { mr = mime ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 64000 }) : new MediaRecorder(stream); }
      catch (e) { mr = new MediaRecorder(stream); }
      rec.mr = mr; rec.stream = stream; rec.chunks = []; rec.mime = mr.mimeType || mime || 'audio/mp4';
      rec.start = Date.now(); rec.starting = false; rec.warned = false;
      var thisRec = rec;
      mr.ondataavailable = function (e) { if (e.data && e.data.size) thisRec.chunks.push(e.data); };
      mr.onstop = function () { finishRecording(thisRec); };
      mr.start(1000);
      state.micProblem = null;
      rec.timer = setInterval(tick, 500);
      startMeter(rec);
      renderAnswerArea();
    }).catch(function (err) {
      rec = null;
      var n = err && err.name;
      state.micProblem = (n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError') ? 'denied'
        : (n === 'NotFoundError' || n === 'DevicesNotFoundError') ? 'nomic' : 'other';
      renderAnswerArea();
    });
  }

  // Sound meter: shows Gordon the mic hears him, and flags silent recordings (e.g. headphones connected).
  var SILENT_LEVEL = 0.02;
  function startMeter(r) {
    r.peak = 0;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      var ctx = new AC(), src = ctx.createMediaStreamSource(r.stream), an = ctx.createAnalyser();
      an.fftSize = 512; src.connect(an);
      var buf = new Uint8Array(an.fftSize);
      r.audioCtx = ctx; r.metered = true;
      var loop = function () {
        if (r.stopped || r.finished) return;
        an.getByteTimeDomainData(buf);
        var sum = 0;
        for (var i = 0; i < buf.length; i++) { var v = (buf[i] - 128) / 128; sum += v * v; }
        var level = Math.sqrt(sum / buf.length);
        if (level > r.peak) r.peak = level;
        var bar = document.getElementById('rec-meter-fill');
        if (bar) bar.style.width = Math.min(100, Math.round(level * 400)) + '%';
        var hint = document.getElementById('rec-silent');
        if (hint) hint.textContent = (r.start && Date.now() - r.start > 4000 && r.peak < SILENT_LEVEL)
          ? 'We can’t hear you yet. If headphones are connected, unplug them or turn off Bluetooth, then try again.' : '';
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    } catch (e) { r.metered = false; }
  }

  function tick() {
    if (!rec || !rec.start) return;
    var sec = (Date.now() - rec.start) / 1000;
    var t = document.getElementById('rec-timer');
    if (t) t.textContent = fmtTime(sec);
    if (sec >= WARN_REC_SEC && !rec.warned) {
      rec.warned = true;
      var w = document.getElementById('rec-warning');
      if (w) w.textContent = 'About a minute left on this recording. Tap to stop, then use “Add more” to keep going.';
    }
    if (sec >= MAX_REC_SEC) stopRecording();
  }

  function stopRecording() {
    if (!rec || !rec.mr) { rec = null; return; }
    if (rec.stopped) return;
    clearInterval(rec.timer);
    rec.ms = Date.now() - rec.start;
    rec.durationSec = Math.max(1, Math.round(rec.ms / 1000));
    try { if (rec.mr.state !== 'inactive') rec.mr.stop(); } catch (e) { finishRecording(rec); }
    if (rec.stream) rec.stream.getTracks().forEach(function (t) { t.stop(); });
    if (rec.audioCtx) { try { rec.audioCtx.close(); } catch (e) {} }
    rec.stopped = true;
  }

  function finishRecording(r) {
    if (r.finished) return;
    r.finished = true;
    if (rec === r) rec = null;
    state.lastSilent = !!(r.metered && r.peak < SILENT_LEVEL);
    var blob = new Blob(r.chunks || [], { type: (r.mime || 'audio/mp4').split(';')[0] });
    var onScreen = state.q && state.mid === r.mid && state.q.id === r.qid;
    if (!blob.size || (r.ms != null && r.ms < MIN_REC_MS)) {
      // A slip of the finger: don't keep a clip with nothing in it.
      state.shortClip = !!(blob.size || r.ms != null) && onScreen;
      state.focusText = false;
      renderAnswerArea();
      return;
    }
    var localId = newLocalId();
    localSrc[localId] = URL.createObjectURL(blob);
    addPlaceholder(r.mid, r.qid, { localId: localId, kind: 'audio', durationSec: r.durationSec, pending: true }, r.mode === 'replace');
    blobToBase64(blob).then(function (b64) {
      enqueueUpload({ localId: localId, moduleId: r.mid, questionId: r.qid, kind: 'audio',
        mimeType: blob.type || 'audio/mp4', base64: b64, durationSec: r.durationSec });
    });
  }

  var player = null;
  function stopPlayback() {
    if (player) { player.pause(); player.onended = null; player = null; }
    var b = document.getElementById('listen-btn');
    if (b) b.textContent = 'Listen back';
  }
  function playAll(srcs, btn) {
    if (player) { stopPlayback(); return; }
    var i = 0;
    player = new Audio();
    player.setAttribute('playsinline', '');
    btn.textContent = 'Stop listening';
    function playNext() {
      if (!player) return;
      if (i >= srcs.length) { stopPlayback(); return; }
      player.src = srcs[i++];
      player.play().catch(function () { stopPlayback(); });
    }
    player.onended = playNext;
    playNext();
  }

  function micHelp(kind) {
    var lines;
    if (kind === 'denied') {
      lines = ['The microphone is switched off for this page. That’s easy to fix:',
        'iPhone or iPad: tap “aA” next to the web address, then Website Settings, then set Microphone to Allow. Then tap “Tap to talk” again.',
        'Android: tap the little icon left of the web address, then Permissions, and turn on Microphone.',
        'Or just type your answer in the box below. That works perfectly well too.'];
    } else if (kind === 'nomic') {
      lines = ['We couldn’t find a microphone on this device. Please type your answer in the box below instead.'];
    } else if (kind === 'unsupported') {
      lines = ['Recording doesn’t work in this browser. Please type your answer in the box below, or open the link in Safari (iPhone/iPad) or Chrome (Android).'];
    } else {
      lines = ['The microphone didn’t start. Please try again, or type your answer in the box below.'];
    }
    return el('div', { className: 'mic-help', role: 'alert' }, lines.map(function (l) { return el('p', { text: l }); }));
  }

  function talkUi() {
    var d = state.draft;
    var audios = (d.media || []).filter(function (m) { return m.kind === 'audio'; });
    var pendingAudio = audios.filter(function (m) { return m.pending; });
    var myUploads = uploadsFor(state.mid, state.q.id).filter(function (u) { return u.kind === 'audio'; });
    var failed = myUploads.some(function (u) { return u.failed; });
    var recording = rec && rec.qid === state.q.id && rec.mid === state.mid;
    var wrap = el('div', { className: 'talk' });

    if (recording) {
      var stopBtn = el('button', { type: 'button', className: 'talk-btn is-recording', id: 'talk-btn',
        'aria-label': 'Recording. Tap to stop', onclick: function () {
          // A quick second tap (a double-tap) must not stop it straight away.
          if (!rec || Date.now() - (rec.tappedAt || 0) < 1000) return;
          state.focusText = true;
          stopRecording();
        } }, [
        svgIcon('stop'), el('span', { className: 'talk-label', text: rec.starting ? 'Starting…' : 'Tap to stop' })
      ]);
      wrap.appendChild(el('div', { className: 'talk-center' }, [
        stopBtn,
        el('p', { className: 'rec-timer', id: 'rec-timer', 'aria-live': 'off', text: fmtTime(rec.start ? (Date.now() - rec.start) / 1000 : 0) }),
        el('p', { className: 'rec-hint', text: rec.starting ? 'If asked, tap “Allow” for the microphone.' : 'I’m listening. Take your time.' }),
        el('div', { className: 'rec-meter', 'aria-hidden': 'true' }, [el('div', { className: 'rec-meter-fill', id: 'rec-meter-fill' })]),
        el('p', { className: 'rec-warning', id: 'rec-silent', role: 'status' }),
        el('p', { className: 'rec-warning', id: 'rec-warning', role: 'status' })
      ]));
      return wrap;
    }

    if (!audios.length) {
      wrap.appendChild(el('div', { className: 'talk-center' }, [
        el('button', { type: 'button', className: 'talk-btn', id: 'talk-btn', 'aria-label': 'Tap to talk. Starts recording your answer',
          onclick: function () { startRecording('append'); } }, [svgIcon('mic'), el('span', { className: 'talk-label', text: 'Tap to talk' })]),
        el('p', { className: 'rec-hint', text: 'Tap once, talk as long as you like (up to 10 minutes), then tap again to stop.' })
      ]));
    } else {
      var list = el('ul', { className: 'rec-list', 'aria-label': 'Your recordings' });
      audios.forEach(function (a, i) {
        list.appendChild(el('li', {}, [
          el('span', { className: 'rec-dot', 'aria-hidden': 'true' }),
          'Recording ' + (i + 1) + (a.durationSec ? ' · ' + fmtTime(a.durationSec) : '') + (a.pending ? (failed ? ' · not sent yet' : ' · sending…') : (PREVIEW ? ' · preview, not saved' : ' · saved'))
        ]));
      });
      wrap.appendChild(list);
      if (pendingAudio.length && !failed) {
        wrap.appendChild(el('p', { className: 'writing', role: 'status' }, [el('span', { className: 'spinner', 'aria-hidden': 'true' }), 'Writing out your words…']));
      } else if (failed) {
        var safe = myUploads.every(function (u) { return u.storedLocally; });
        wrap.appendChild(el('p', { className: 'warn-box', role: 'status', text: 'Not saved yet, we’ll keep trying. ' +
          (safe ? 'Your recording is kept safely on this device.' : 'Please keep this page open until it says Saved.') }));
      } else if (PREVIEW) {
        // Preview: nothing is sent, so there are no written-out words and nothing is saved.
      } else if (state.lastNoTranscript && state.lastSilent) {
        wrap.appendChild(el('p', { className: 'warn-box', role: 'status', text: 'We couldn’t hear anything in that recording. If headphones are connected, unplug them or turn off Bluetooth, then tap “Record again”.' }));
      } else if (state.lastNoTranscript) {
        wrap.appendChild(el('p', { className: 'help', text: 'Your recording is saved. We couldn’t write out the words this time, and that’s fine: Jasper can listen to it.' }));
      }
      var srcs = audios.map(function (a) { return localSrc[a.mediaId] || localSrc[a.localId] || api.playableSrc(a); }).filter(Boolean);
      var actions = el('div', { className: 'talk-actions' }, [
        srcs.length ? el('button', { type: 'button', className: 'btn btn-secondary', id: 'listen-btn', 'aria-label': 'Listen back to your recording',
          onclick: function (e) { playAll(srcs, e.currentTarget); }, text: 'Listen back' }) : null,
        el('button', { type: 'button', className: 'btn btn-secondary', 'aria-label': 'Record again, replacing what you recorded',
          disabled: pendingAudio.length && !failed ? true : null,
          onclick: function () {
            if (window.confirm('Record again? This replaces your recording and the words written out from it.')) { stopPlayback(); startRecording('replace'); }
          }, text: 'Record again' }),
        el('button', { type: 'button', className: 'btn btn-secondary', 'aria-label': 'Add more: record another bit to add on',
          disabled: pendingAudio.length && !failed ? true : null,
          onclick: function () { stopPlayback(); startRecording('append'); } }, [svgIcon('mic'), 'Add more'])
      ]);
      wrap.appendChild(actions);
    }

    if (state.shortClip) wrap.appendChild(el('p', { className: 'warn-box', role: 'status', text: 'That was very short, try again. Tap once to start, talk, then tap again to stop.' }));
    if (state.micProblem) wrap.appendChild(micHelp(state.micProblem));

    var label = audios.length ? 'Here are your words. Change anything you like.' : 'Prefer to type?';
    var ta = el('textarea', { id: 'answer-text', className: 'field field-long', rows: audios.length ? '7' : '4', value: d.text || '',
      'aria-label': audios.length ? 'Your words, written out. You can change them.' : 'Prefer to type? Type your answer here' });
    var note = wireText(ta, function (v) { state.draft.text = v; });
    wrap.appendChild(el('div', { className: 'field-wrap' }, [
      el('label', { className: 'field-label', 'for': 'answer-text', text: label }), ta, note
    ]));
    return wrap;
  }

  function refreshUploadUi() {
    if (state.q && answerArea && (state.q.type === 'talk' || state.q.type === 'photo' || state.q.type === 'react')) {
      if (!(rec && rec.mr && rec.mr.state === 'recording')) renderAnswerArea();
    }
  }

  /* ---------------- Done ---------------- */

  function renderDone(mod) {
    clear();
    var m = mod.module;
    if (!PREVIEW) api.lsDel('gc_pos_' + m.id);
    root.appendChild(el('div', { className: 'screen center done' }, [
      el('div', { className: 'done-mark', 'aria-hidden': 'true', text: '✓' }),
      el('h1', { className: 'title', text: 'Thank you, Gordon' }),
      el('p', { className: 'lead', text: 'That’s the end of “' + m.title + '”. Every answer is saved, and Jasper will read them soon. You can come back and change anything whenever you like.' }),
      statusNode = el('p', { className: 'save-status', role: 'status', 'aria-live': 'polite' }),
      el('div', { className: 'stack' }, [
        el('a', { className: 'btn btn-primary', href: '#/', text: 'Back to home' }),
        el('a', { className: 'btn btn-secondary', href: qHash(m.id, 0), text: 'Look over my answers' })
      ])
    ]));
    setStatus(PREVIEW ? 'preview' : isQueueEmpty() ? 'saved' : (state.status === 'offline' ? 'offline' : 'saving'));
    focusHeading();
  }

  /* ---------------- Boot ---------------- */

  if (api.demo || api.isAdmin()) {
    var tag = document.getElementById('mode-tag');
    if (tag) { tag.textContent = api.demo ? 'Demo mode' : 'Preview (admin)'; tag.hidden = false; }
  }
  if (PREVIEW) {
    document.body.insertBefore(el('p', { className: 'preview-banner', role: 'note',
      text: 'Preview: answers are not saved, and opening things in “Have a look” is not recorded' }), document.body.firstChild);
  }
  // A key from the link is only remembered for Gordon if it is his key, not the admin key.
  if (api.keyFromUrl && !api.demo) {
    api.ping().then(function (res) { api.forgetIfAdminKey(res && res.role); }, function () { /* offline: keep it */ });
  }
  sendLeftoverDrafts();
  route();
  if (!isQueueEmpty()) retryAll();
})();
