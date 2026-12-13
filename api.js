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
        return { ok: true, modules: mods, answers: rows, materials: demoMaterialList(true) };
      });
    },
    saveModule: function (body) {
      var d = db();
      d.modules[body.module.id] = body.module;
      saveDb(d);
      demoModulesPromise = null;
      return Promise.resolve({ ok: true, saved: true });
    },
    materials: function () {
      return delay(150).then(function () { return { ok: true, materials: demoMaterialList(!!admin) }; });
    },
    openedMaterial: function (body) {
      if (admin) return Promise.resolve({ ok: true }); // Jasper looking: not counted
      var d = db();
      d.materialOpens = d.materialOpens || {};
      var o = d.materialOpens[body.materialId] || { openCount: 0 };
      var now = new Date().toISOString();
      if (!o.firstOpened) o.firstOpened = now;
      o.lastOpened = now;
      o.openCount = (o.openCount || 0) + 1;
      d.materialOpens[body.materialId] = o;
      saveDb(d);
      return Promise.resolve({ ok: true });
    }
  };

  function demoMaterialList(adminView) {
    var opens = db().materialOpens || {};
    return demoMaterials().map(function (m) {
      var o = opens[m.id] || {};
      var out = Object.assign({}, m, { opened: !!o.firstOpened });
      if (o.firstOpened) out.firstOpened = o.firstOpened;
      if (adminView) { out.status = 'live'; out.openCount = o.openCount || 0; out.lastOpened = o.lastOpened || ''; }
      return out;
    });
  }

  // Three sample materials for demo mode. Dates are "yyyy-MM-dd", a few days back from today.
  function demoMaterials() {
    function daysAgo(n) {
      var t = new Date(Date.now() - n * 86400000);
      return t.getFullYear() + '-' + ('0' + (t.getMonth() + 1)).slice(-2) + '-' + ('0' + t.getDate()).slice(-2);
    }
    return [
      { id: 'demo-m1', title: 'The new labels: first look', url: 'https://example.com/new-labels',
        note: 'Jasper’s first go at the new labels. Take your time, then tell us what you think.',
        highlight: true, order: 1, added: daysAgo(0), relatedModule: 'brand-feedback' },
      { id: 'demo-m2', title: 'A short article worth a read', url: 'https://example.com/article',
        note: 'About five minutes to read. No need to reply.', highlight: false, order: 2, added: daysAgo(3), relatedModule: '' },
      { id: 'demo-m3', title: 'Old photos Jasper found', url: 'https://example.com/photos',
        note: 'A folder of photos. Do any of these bring back memories?', highlight: false, order: '', added: daysAgo(10), relatedModule: '' }
    ];
  }

  /* ---------------- Materials helpers (shared by both pages) ---------------- */

  function isYes(v) { return v === true || v === 1 || /^(yes|y|true|1)$/i.test(String(v == null ? '' : v).trim()); }
  function httpsUrl(u) { u = String(u || '').trim(); return /^https:\/\/[^\s]+$/i.test(u) ? u : null; }
  function addedTime(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return 0;
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    var t = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : Date.parse(s);
    return isNaN(t) ? 0 : t;
  }

  // Cleans the list (untrusted Sheet values), sorts it like the Sheet says, and splits it into
  // "Start here" (the first 3 highlighted LIVE ones) and the rest, exactly as Gordon sees it. Drafts never take a
  // Start-here slot: they come back separately in `drafts` (for Jasper's preview). `all` = live items only, in
  // Gordon's order (start then rest). opts.liveOnly: leave drafts out altogether.
  function arrangeMaterials(list, opts) {
    var items = (Array.isArray(list) ? list : []).map(function (m, i) {
      if (!m || typeof m !== 'object') return null;
      var url = httpsUrl(m.url);
      var title = String(m.title == null ? '' : m.title).trim();
      if (!url || !title) return null;
      var status = String(m.status || 'live').trim().toLowerCase() || 'live';
      if (status === 'hidden') return null;
      if (opts && opts.liveOnly && status !== 'live') return null;
      var ord = m.order === '' || m.order == null ? NaN : Number(m.order);
      return Object.assign({}, m, { id: String(m.id || ''), title: title, url: url,
        note: String(m.note == null ? '' : m.note).trim(), status: status, highlight: isYes(m.highlight),
        relatedModule: String(m.relatedModule || '').trim(), _ord: isFinite(ord) ? ord : null,
        _added: addedTime(m.added), _i: i });
    }).filter(function (m) { return m && m.id; });
    items.sort(function (a, b) {
      if (a._ord != null && b._ord != null && a._ord !== b._ord) return a._ord - b._ord;
      if ((a._ord != null) !== (b._ord != null)) return a._ord != null ? -1 : 1;
      if (a._ord == null && a._added !== b._added) return b._added - a._added;
      return a._i - b._i;
    });
    var start = [], rest = [], drafts = [];
    items.forEach(function (m) {
      if (m.status !== 'live') { drafts.push(m); return; }
      (m.highlight && start.length < 3 ? start : rest).push(m);
    });
    return { start: start, rest: rest, drafts: drafts, all: start.concat(rest) };
  }

  // "13 Dec" (plus the year if it isn't this year). Date-only values are taken as that calendar day.
  function fmtAdded(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    var dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
    var t = addedTime(s);
    if (!t) return s.length <= 20 ? s : '';
    var tz = dateOnly ? 'UTC' : 'Australia/Melbourne';
    var d = new Date(t);
    var opts = { day: 'numeric', month: 'short', timeZone: tz };
    var year = d.toLocaleDateString('en-AU', { year: 'numeric', timeZone: tz });
    if (year !== new Date().toLocaleDateString('en-AU', { year: 'numeric', timeZone: 'Australia/Melbourne' })) opts.year = 'numeric';
    try { return d.toLocaleDateString('en-AU', opts); } catch (e) { return s; }
  }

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
    // Things Jasper would like Gordon to look at. An older back end without materials answers with an error.
    materials: function () {
      return DEMO ? demo.materials() : httpGet({ action: 'materials' });
    },
    // Fire-and-forget note that Gordon opened one. keepalive lets it finish even if the page goes away.
    openedMaterial: function (id) {
      var body = { action: 'openedMaterial', materialId: id };
      return DEMO ? demo.openedMaterial(body) : httpPost(body, { keepalive: true });
    },
    arrangeMaterials: arrangeMaterials,
    fmtAdded: fmtAdded,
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
