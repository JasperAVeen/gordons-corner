/* Gordon's Corner: API client shared by index.html and answers.html.
 * Talks to the Apps Script backend, or (when GC_CONFIG.backendUrl is empty)
 * runs a demo backend in this browser using localStorage and bundled modules.
 */
(function () {
  'use strict';

  var cfg = window.GC_CONFIG || {};
  var BACKEND = String(cfg.backendUrl || '').trim();
  var DEMO = !BACKEND;
  var params = new URLSearchParams(window.location.search);

  function lsGet(key, fallback) {
    try {
      var v = window.localStorage.getItem(key);
      return v == null ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  }
  function lsSet(key, value) {
    try { window.localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; }
  }
  function lsDel(key) { try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ } }

  // Keys: from the URL; Gordon's key is remembered in case a home-screen shortcut drops it.
  // The admin key never goes in Gordon's slot (see forgetIfAdminKey below for ?k=ADMIN_KEY).
  var k = params.get('k') || '';
  var admin = params.get('admin') || '';
  var keyFromUrl = !!(k && !admin);
  var previousK = lsGet('gc_k', '') || '';
  if (admin) k = '';
  else if (k) lsSet('gc_k', k);
  else k = previousK;

  function ApiError(message, opts) {
    var err = new Error(message);
    err.offline = !!(opts && opts.offline);
    err.server = !!(opts && opts.server);
    err.notAllowed = !!(opts && opts.notAllowed);
    // permanent: the server read the request and said no (too long, not found, not allowed, closed topic...).
    // Sending it again won't help. Everything else (no connection, server hiccup) is worth retrying.
    err.permanent = !!(opts && opts.permanent);
    return err;
  }

  // Server messages that mean "try again later" rather than "no".
  var TEMPORARY_ERROR = /try again|busy|out of storage/i;

  function authParams() {
    var p = {};
    if (k) p.k = k;
    if (admin) p.admin = admin;
    return p;
  }

  function handleResponse(res) {
    return res.text().then(function (txt) {
      var data;
      try { data = JSON.parse(txt); } catch (e) {
        throw ApiError('The server sent something unexpected.', { server: true });
      }
      if (!data || data.ok !== true) {
        var msg = (data && data.error) || 'Something went wrong.';
        throw ApiError(msg, { server: true, notAllowed: msg === 'Not allowed',
          permanent: !!(data && data.error) && !TEMPORARY_ERROR.test(msg) });
      }
      return data;
    });
  }

  function netFail() { throw ApiError('No connection', { offline: true }); }

  function httpGet(query) {
    var q = Object.assign({}, authParams(), query);
    var qs = Object.keys(q).map(function (key) {
      return encodeURIComponent(key) + '=' + encodeURIComponent(q[key]);
    }).join('&');
    var url = BACKEND + (BACKEND.indexOf('?') >= 0 ? '&' : '?') + qs;
    return fetch(url, { method: 'GET', redirect: 'follow' }).then(handleResponse, netFail);
  }

  function httpPost(body, opts) {
    var b = JSON.stringify(Object.assign({}, authParams(), body));
    var init = {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: b
    };
    // keepalive lets a small save finish while the page closes (browsers cap it at 64 KB).
    if (opts && opts.keepalive && b.length < 60000) init.keepalive = true;
    return fetch(BACKEND, init).then(handleResponse, netFail);
  }

  /* ---------------- Demo backend (localStorage) ---------------- */

  var DEMO_DB = 'gc_demo_db_v1';
  var demoMediaMem = {}; // mediaId -> data URL (kept for this page load)
  var demoModulesPromise = null;

  function db() {
    var d = lsGet(DEMO_DB, null);
    if (!d || typeof d !== 'object') d = {};
    d.answers = d.answers || {};
    d.modules = d.modules || {};
    return d;
  }
  function saveDb(d) {
    if (!lsSet(DEMO_DB, d)) throw ApiError('This browser is out of storage space.', { server: true });
  }

  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function loadDemoModules() {
    if (!demoModulesPromise) {
      var list = window.GC_DEMO_MODULES || [];
      demoModulesPromise = Promise.all(list.map(function (path) {
        return fetch(path, { cache: 'no-cache' }).then(function (r) {
          if (!r.ok) throw new Error('Could not load ' + path);
          return r.json();
        }).catch(function (e) {
          if (window.console) console.warn('[demo] ' + e.message);
          return null;
        });
      })).then(function (mods) { return mods.filter(Boolean); });
    }
    return demoModulesPromise.then(function (files) {
      var overrides = db().modules;
      var byId = {};
      var order = [];
      files.forEach(function (m) { if (!byId[m.id]) order.push(m.id); byId[m.id] = m; });
      Object.keys(overrides).forEach(function (id) { if (!byId[id]) order.push(id); byId[id] = overrides[id]; });
      return order.map(function (id) { return byId[id]; });
    });
  }

  function allQuestions(module) {
    var out = [];
    (module.sections || []).forEach(function (s) {
      (s.questions || []).forEach(function (q) { out.push({ section: s, q: q }); });
    });
    return out;
  }

  function hasContent(a) {
    if (!a) return false;
    if (a.text && String(a.text).trim()) return true;
    if (a.choices && a.choices.length) return true;
    if (a.other && String(a.other).trim()) return true;
    if (typeof a.rating === 'number' && a.rating > 0) return true;
    if (a.media && a.media.some(function (m) { return m && m.mediaId; })) return true;
    return false;
  }

  function summary(m, answers) {
    var qs = allQuestions(m);
    var answered = qs.filter(function (x) { return hasContent(answers[x.q.id]); }).length;
    return { id: m.id, title: m.title, intro: m.intro, status: m.status,
      questionCount: qs.length, answeredCount: answered };
  }

  function visibleInDemo(m) {
    // Demo mode: drafts are visible so Jasper can test; closed modules only for admin.
    return admin ? true : m.status !== 'closed';
  }

  var demo = {
    modules: function () {
      return loadDemoModules().then(function (mods) {
        var d = db();
        return { ok: true, modules: mods.filter(visibleInDemo).map(function (m) {
          return summary(m, d.answers[m.id] || {});
        }) };
      });
    },
    module: function (id) {
      return loadDemoModules().then(function (mods) {
        var m = mods.filter(function (x) { return x.id === id; })[0];
        if (!m || !visibleInDemo(m)) throw ApiError('That topic was not found.', { server: true, permanent: true });
        return { ok: true, module: m, answers: db().answers[id] || {} };
      });
    },
    saveAnswer: function (body) {
      return delay(150).then(function () {
        var d = db();
        var a = Object.assign({}, body.answer);
        a.updatedAt = a.updatedAt || new Date().toISOString();
        d.answers[body.moduleId] = d.answers[body.moduleId] || {};
        d.answers[body.moduleId][body.questionId] = a;
        saveDb(d);
        return { ok: true, saved: a };
      });
    },
    uploadMedia: function (body) {
      return delay(body.kind === 'audio' ? 1200 : 300).then(function () {
        var id = 'demo-' + body.kind + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        var dataUrl = 'data:' + (body.mimeType || 'application/octet-stream') + ';base64,' + body.base64;
        demoMediaMem[id] = dataUrl;
        // Keep small files across reloads; big recordings live in memory for this visit only.
        if (dataUrl.length < 1500000) lsSet('gc_demo_media_' + id, dataUrl);
        var res = { ok: true, mediaId: id, url: 'demo:' + id };
        if (body.kind === 'audio') {
          var n = Math.max(1, Math.round(Number(body.durationSec) || 0));
          res.transcript = '(Demo transcript: your recording was ' + n + ' second' + (n === 1 ? '' : 's') + ' long.)';
        }
        return res;
      });
    },
    answers: function () {
      return loadDemoModules().then(function (mods) {
        var d = db();
        var rows = [];
        mods.forEach(function (m) {
          var ans = d.answers[m.id] || {};
          allQuestions(m).forEach(function (x) {
            var a = ans[x.q.id];
            if (!a) return;
            rows.push({
              updatedAt: a.updatedAt, moduleId: m.id, sectionTitle: x.section.title,
              questionId: x.q.id, prompt: x.q.prompt, type: x.q.type,
              text: a.text || '', choices: (a.choices || []).join(', '), other: a.other || '',
              rating: a.rating || '', transcript: (a.media || []).map(function (mm) { return mm.transcript || ''; }).filter(Boolean).join('\n\n'),
              mediaLinks: (a.media || []).map(function (mm) { return mm.url; }).join('\n'),
              'private': !!a['private'], skipped: !!a.skipped, rawJson: JSON.stringify(a)
            });
          });
        });
        return { ok: true, modules: mods, answers: rows };
      });
    },
    saveModule: function (body) {
      var d = db();
      d.modules[body.module.id] = body.module;
      saveDb(d);
      demoModulesPromise = null;
      return Promise.resolve({ ok: true, saved: true });
    }
  };

  /* ---------------- Public API ---------------- */

  window.GCApi = {
    demo: DEMO,
    keys: { k: k, admin: admin },
    hasKey: function () { return DEMO || !!(k || admin); },
    isAdmin: function () { return !!admin; },
    hasContent: hasContent,
    allQuestions: allQuestions,
    lsGet: lsGet, lsSet: lsSet, lsDel: lsDel,

    listModules: function () {
      return DEMO ? demo.modules() : httpGet({ action: 'modules' });
    },
    getModule: function (id) {
      return DEMO ? demo.module(id) : httpGet({ action: 'module', id: id });
    },
    // Called once the server says which key this is: an admin key typed as ?k= is not kept for Gordon.
    forgetIfAdminKey: function (role) {
      if (role !== 'admin' || !keyFromUrl) return;
      if (previousK && previousK !== k) lsSet('gc_k', previousK); else lsDel('gc_k');
    },
    keyFromUrl: keyFromUrl,
    ping: function () {
      return DEMO ? Promise.resolve({ ok: true, role: admin ? 'admin' : 'gordon' }) : httpGet({ action: 'ping' });
    },
    saveAnswer: function (moduleId, questionId, answer, opts) {
      var body = { action: 'saveAnswer', moduleId: moduleId, questionId: questionId, answer: answer };
      return DEMO ? demo.saveAnswer(body) : httpPost(body, opts);
    },
    uploadMedia: function (o) {
      var body = { action: 'uploadMedia', moduleId: o.moduleId, questionId: o.questionId,
        kind: o.kind, mimeType: o.mimeType, base64: o.base64 };
      if (o.durationSec != null) body.durationSec = o.durationSec;
      if (o.uploadId) body.uploadId = o.uploadId;
      return DEMO ? demo.uploadMedia(body) : httpPost(body);
    },
    getAllAnswers: function () {
      return DEMO ? demo.answers() : httpGet({ action: 'answers' });
    },
    saveModule: function (module) {
      var body = { action: 'saveModule', module: module };
      return DEMO ? demo.saveModule(body) : httpPost(body);
    },
    // A URL that an <audio>/<img> can use directly, or null (e.g. a Drive view link).
    playableSrc: function (media) {
      if (!media || !media.url) return null;
      var url = String(media.url);
      if (url.indexOf('demo:') === 0) {
        var id = url.slice(5);
        return demoMediaMem[id] || lsGet('gc_demo_media_' + id, null);
      }
      if (/^(data:|blob:)/.test(url)) return url;
      return null;
    }
  };
})();
