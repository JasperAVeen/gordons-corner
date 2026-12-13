/**
 * Gordon's Corner: back end (Google Apps Script, bound to the "Gordon's Corner answers" Sheet).
 *
 * Deploy as a web app: Execute as "Me", Who has access "Anyone". See SETUP.md.
 *
 * API (every response is JSON: {ok:true, ...} or {ok:false, error:"..."}):
 *   GET  ?action=modules&k=KEY            -> {modules:[{id,title,intro,status,questionCount,answeredCount}]}
 *   GET  ?action=module&id=ID&k=KEY       -> {module:{...}, answers:{[questionId]: Answer}}
 *   POST {action:"saveAnswer", k, moduleId, questionId, answer}            -> {saved: Answer}
 *   POST {action:"uploadMedia", k, moduleId, questionId, kind, mimeType, base64, durationSec?, uploadId?}
 *                                         -> {mediaId, url, kind, durationSec?, transcript?, transcribeError?}
 *   GET  ?action=answers&admin=KEY[&moduleId=ID] -> {modules:[full module json], answers:[Row], materials:[Material]}
 *   POST {action:"saveModule", admin, module}  -> {saved:true, id}
 *   GET  ?action=ping&k=KEY               -> {role:"gordon"|"admin"}  (handy for checking a key)
 *   GET  ?action=materials&k=KEY          -> {materials:[Material]}   (Gordon: live only; admin: all but hidden)
 *   POST {action:"openedMaterial", k, materialId} -> {recorded:true|false}  (admin opens are never recorded)
 *   Material = {id, title, note, url, highlight, order (number|null), added ("yyyy-mm-dd" or ""), relatedModule,
 *               opened, firstOpened? (ISO)}  + for admin: {status, openCount, lastOpened? (ISO)}
 *   Admin only (materials and answers): skippedMaterials:[{row, title, reason}] = rows of the Materials tab that
 *               were left out (e.g. "no title", "link must start with https://", "header 'url' not found").
 * POST bodies are sent as text/plain JSON strings (no CORS preflight). GET and POST share one router.
 *
 * Script Properties: GORDON_KEY, ADMIN_KEY, OPENAI_API_KEY (optional),
 * TRANSCRIBE_MODEL (optional, default gpt-4o-mini-transcribe), MEDIA_FOLDER_ID (set by setup()).
 */

var ANSWER_HEADERS = ['updatedAt', 'moduleId', 'sectionTitle', 'questionId', 'prompt', 'type', 'text',
  'choices', 'other', 'rating', 'transcript', 'mediaLinks', 'private', 'skipped', 'rawJson'];
var MODULE_HEADERS = ['id', 'status', 'title', 'json', 'updatedAt'];
// Materials tab: Jasper edits it by hand. The last three columns are written by the back end only.
var MATERIAL_HEADERS = ['id', 'title', 'note', 'url', 'highlight', 'status', 'order', 'added', 'relatedModule',
  'firstOpened', 'lastOpened', 'openCount'];
var MEDIA_FOLDER_NAME = "Gordon's Corner media";
var DEFAULT_TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
var MAX_CELL = 49000;                 // Google Sheets cells hold at most 50,000 characters
var MAX_MEDIA_BYTES = 24 * 1024 * 1024; // OpenAI's transcription limit is 25 MB
var UPLOAD_MEMORY_SEC = 6 * 60 * 60;    // a retried upload (same uploadId) within 6 hours returns the first result
var ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/; // question ids: letters, numbers and dashes

// ---------------------------------------------------------------- one-off setup (run from the editor)

/** Run once from the Apps Script editor. Safe to run again: it never overwrites existing keys or data. */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSheet_(ss, 'Answers', ANSWER_HEADERS);
  ensureSheet_(ss, 'Modules', MODULE_HEADERS);
  ensureSheet_(ss, 'Materials', MATERIAL_HEADERS);
  var folder = getMediaFolder_();
  var props = PropertiesService.getScriptProperties();
  ['GORDON_KEY', 'ADMIN_KEY'].forEach(function (name) {
    if (!props.getProperty(name)) props.setProperty(name, randomKey_());
  });
  Logger.log('Setup done.');
  Logger.log('GORDON_KEY = ' + props.getProperty('GORDON_KEY') + '   (goes in Gordon\'s link: index.html?k=...)');
  Logger.log('ADMIN_KEY  = ' + props.getProperty('ADMIN_KEY') + '   (goes in Jasper\'s link: answers.html?admin=...)');
  Logger.log('Media folder: ' + folder.getUrl());
  Logger.log(props.getProperty('OPENAI_API_KEY') ? 'OPENAI_API_KEY is set: recordings will be written out.'
    : 'OPENAI_API_KEY is not set yet: add it in Project Settings > Script Properties to get transcripts.');
  Logger.log('Next: Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone) and copy the /exec URL.');
}

/**
 * Optional alternative to Project Settings > Script Properties (which is the preferred way).
 * Paste your key between the quotes, run this once, then DELETE the key from the code again.
 */
function setOpenAiKey() {
  var key = 'PASTE_YOUR_OPENAI_KEY_HERE';
  if (!key || key.indexOf('PASTE_') === 0) throw new Error('Paste your OpenAI key into setOpenAiKey() first.');
  PropertiesService.getScriptProperties().setProperty('OPENAI_API_KEY', key.trim());
  Logger.log('OPENAI_API_KEY saved. Now remove the key from the code and save the file.');
}

// ---------------------------------------------------------------- web entry points

function doGet(e) { return handle_((e && e.parameter) || {}); }

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'Bad request' });
  }
  // Query params (e.g. ?action=) are allowed too; the body wins.
  var params = (e && e.parameter) || {};
  Object.keys(params).forEach(function (p) { if (body[p] === undefined) body[p] = params[p]; });
  return handle_(body);
}

/** Routes a request (GET params or POST body) to an action and wraps the result as JSON. */
function handle_(req) {
  try {
    var role = roleFor_(req);
    if (!role) return json_({ ok: false, error: 'Not allowed' });
    var actions = { ping: actPing_, modules: actModules_, module: actModule_, saveAnswer: actSaveAnswer_,
      uploadMedia: actUploadMedia_, answers: actAnswers_, saveModule: actSaveModule_,
      materials: actMaterials_, openedMaterial: actOpenedMaterial_ };
    var name = String(req.action || '');
    if (!Object.prototype.hasOwnProperty.call(actions, name)) return json_({ ok: false, error: 'Unknown action' });
    var fn = actions[name];
    var out = fn(req, role);
    out.ok = true;
    return json_(out);
  } catch (err) {
    var msg = (err && err.userMessage) || 'Something went wrong on the server. Please try again.';
    if (!(err && err.userMessage)) console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: msg });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** An error whose message is safe to show to the caller. */
function fail_(message) { var e = new Error(message); e.userMessage = message; return e; }

// ---------------------------------------------------------------- keys

/** Returns "admin", "gordon" or null. The admin key works in either `admin` or `k`. */
function roleFor_(req) {
  var props = PropertiesService.getScriptProperties();
  var adminKey = props.getProperty('ADMIN_KEY'), gordonKey = props.getProperty('GORDON_KEY');
  var given = [req.admin, req.k];
  for (var i = 0; i < given.length; i++) {
    if (adminKey && safeEquals_(String(given[i] || ''), adminKey)) return 'admin';
  }
  if (gordonKey && safeEquals_(String(req.k || ''), gordonKey)) return 'gordon';
  return null;
}

/** Compares strings without stopping at the first difference (constant-time-ish). */
function safeEquals_(a, b) {
  if (!a || !b) return false;
  var diff = a.length ^ b.length;
  var n = Math.max(a.length, b.length);
  for (var i = 0; i < n; i++) diff |= (a.charCodeAt(i % a.length) ^ b.charCodeAt(i % b.length));
  return diff === 0;
}

function randomKey_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 32);
}

// ---------------------------------------------------------------- actions

function actPing_(req, role) { return { role: role }; }

function actModules_(req, role) {
  var latest = latestAnswers_();
  var list = visibleModules_(role).map(function (m) {
    var qs = questionsOf_(m), answered = 0;
    qs.forEach(function (q) { if (isAnswered_(latest[m.id + '|' + q.question.id])) answered++; });
    return { id: m.id, title: m.title, intro: m.intro || '', status: m.status,
      questionCount: qs.length, answeredCount: answered };
  });
  return { modules: list };
}

function actModule_(req, role) {
  var m = getVisibleModule_(req.id || req.moduleId, role);
  var latest = latestAnswers_(), answers = {};
  questionsOf_(m).forEach(function (q) {
    var a = latest[m.id + '|' + q.question.id];
    if (a) answers[q.question.id] = a;
  });
  return { module: m, answers: answers };
}

/** Admin preview (index.html?admin=KEY) must never overwrite Gordon's answers. */
function refuseAdminWrite_(role) {
  if (role === 'admin') throw fail_('Preview: answers are not saved');
}

function actSaveAnswer_(req, role) {
  refuseAdminWrite_(role);
  var m = getVisibleModule_(req.moduleId, role);
  var q = findQuestion_(m, req.questionId);
  var a = cleanAnswer_(req.answer);
  a.updatedAt = new Date().toISOString(); // server time decides "latest"
  var raw = JSON.stringify(a);
  if (raw.length > MAX_CELL) throw fail_('That answer is too long to save in one go. Please split it up.');
  var media = a.media || [];
  var row = [a.updatedAt, m.id, q.section.title || '', q.question.id, q.question.prompt || '', q.question.type || '',
    a.text || '', (a.choices || []).join('; '), a.other || '', a.rating == null ? '' : a.rating,
    media.map(function (x) { return x.transcript || ''; }).filter(String).join('\n\n'),
    media.map(function (x) { return x.url || ''; }).filter(String).join('\n'),
    a['private'] ? 'yes' : '', a.skipped ? 'yes' : '', raw].map(cellSafe_);
  row[1] = textCell_(m.id); row[3] = textCell_(q.question.id);
  withLock_(function () { sheet_('Answers', ANSWER_HEADERS).appendRow(row); });
  return { saved: a };
}

function actUploadMedia_(req, role) {
  refuseAdminWrite_(role);
  var m = getVisibleModule_(req.moduleId, role);
  var q = findQuestion_(m, req.questionId);
  // A retry of an upload that already worked (e.g. the reply was lost) gets the same answer, not a second file.
  var memoKey = uploadMemoKey_(req.uploadId, m.id, q.question.id);
  var remembered = memoKey ? cacheGet_(memoKey) : null;
  if (remembered) return remembered;
  var kind = req.kind === 'photo' ? 'photo' : req.kind === 'audio' ? 'audio' : null;
  if (!kind) throw fail_('Unknown media kind');
  var mime = String(req.mimeType || '').split(';')[0].trim().toLowerCase()
    || (kind === 'audio' ? 'audio/webm' : 'image/jpeg');
  var b64 = String(req.base64 || '').replace(/^data:[^,]*,/, '');
  if (!b64) throw fail_('No file received');
  var bytes;
  try { bytes = Utilities.base64Decode(b64); } catch (err) { throw fail_('The file could not be read'); }
  if (bytes.length > MAX_MEDIA_BYTES) throw fail_('That file is too big. Please keep recordings under 10 minutes.');

  var ext = extensionFor_(mime, kind);
  var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  var name = slug_(m.id) + '_' + slug_(q.question.id) + '_' + stamp + '.' + ext;
  var blob = Utilities.newBlob(bytes, mime, name);
  var file = getMediaFolder_().createFile(blob); // default sharing: private to the owner (Jasper)

  var out = { mediaId: file.getId(), url: file.getUrl(), kind: kind };
  var dur = Number(req.durationSec);
  if (isFinite(dur) && dur > 0) out.durationSec = Math.round(dur);
  if (kind === 'audio') {
    var t = transcribe_(bytes, mime, ext);
    out.transcript = t.text;
    if (t.error) out.transcribeError = t.error;
  }
  if (memoKey) cachePut_(memoKey, out);
  return out;
}

function uploadMemoKey_(uploadId, moduleId, questionId) {
  var id = String(uploadId || '');
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) return null;
  return 'up|' + moduleId + '|' + questionId + '|' + id;
}

/** CacheService helpers: never let a cache problem break a save. */
function cacheGet_(key) {
  try {
    var v = CacheService.getScriptCache().get(key);
    return v ? JSON.parse(v) : null;
  } catch (err) { return null; }
}
function cachePut_(key, value) {
  try { CacheService.getScriptCache().put(key, JSON.stringify(value), UPLOAD_MEMORY_SEC); }
  catch (err) { console.error('Cache put failed: ' + err); }
}

function actAnswers_(req, role) {
  if (role !== 'admin') throw fail_('Not allowed');
  var modules = readModules_();
  if (req.moduleId) modules = modules.filter(function (m) { return m.id === req.moduleId; });
  var latestRows = latestAnswers_(true), rows = [], used = {};
  modules.forEach(function (m) {
    questionsOf_(m).forEach(function (q) {
      var key = m.id + '|' + q.question.id, hit = latestRows[key];
      if (!hit) return;
      used[key] = true;
      rows.push(answerRow_(m.id, m.title, q.section.title, q.question, hit));
    });
  });
  // Answers whose question has since been removed from its module: still returned, at the end.
  var titles = {};
  readModules_().forEach(function (m) { titles[m.id] = m.title; });
  Object.keys(latestRows).forEach(function (key) {
    var hit = latestRows[key];
    if (used[key] || (req.moduleId && hit.moduleId !== req.moduleId)) return;
    rows.push(answerRow_(hit.moduleId, titles[hit.moduleId] || hit.moduleId, hit.sectionTitle,
      { id: hit.questionId, prompt: hit.prompt, type: hit.type }, hit, true));
  });
  // Jasper's page also lists the materials with open stats. A messy Materials tab must not hide the answers.
  var materials = [], skipped = [], materialsError;
  try { var mv = materialsView_('admin'); materials = mv.materials; skipped = mv.skipped; }
  catch (err) { console.error(err && err.stack ? err.stack : err); materialsError = 'The Materials tab could not be read.'; }
  var out = { modules: modules, answers: rows, materials: materials, skippedMaterials: skipped };
  if (materialsError) out.materialsError = materialsError;
  return out;
}

/** One Row for Jasper's page. */
function answerRow_(moduleId, moduleTitle, sectionTitle, question, hit, orphan) {
  var row = { moduleId: moduleId, moduleTitle: moduleTitle || '', sectionTitle: sectionTitle || '',
    questionId: question.id, prompt: question.prompt || '', type: question.type || '',
    'private': !!(hit.answer['private'] || question['private']), answer: hit.answer,
    updatedAt: hit.answer.updatedAt || '', versions: hit.versions };
  if (orphan) row.removedQuestion = true;
  return row;
}

function actSaveModule_(req, role) {
  if (role !== 'admin') throw fail_('Not allowed');
  var m = req.module;
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch (err) { throw fail_('Module is not valid JSON'); } }
  if (!m || typeof m !== 'object') throw fail_('No module given');
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(m.id || ''))) throw fail_('Module id must be lowercase letters, numbers and dashes');
  if (!m.title) throw fail_('Module needs a title');
  if (!Array.isArray(m.sections)) throw fail_('Module needs a sections list');
  m.status = m.status || 'draft';
  if (['draft', 'live', 'closed'].indexOf(m.status) < 0) throw fail_('Status must be draft, live or closed');
  var seen = {};
  m.sections.forEach(function (s) {
    if (!s || !Array.isArray(s.questions)) throw fail_('Every section needs a questions list');
    s.questions.forEach(function (q) {
      if (!q || !q.id || !q.type) throw fail_('Every question needs an id and a type');
      if (typeof q.id !== 'string' || !ID_PATTERN.test(q.id)) throw fail_('Question ids must be letters, numbers and dashes: ' + String(q.id).slice(0, 64));
      if (seen[q.id]) throw fail_('Question id used twice: ' + q.id);
      seen[q.id] = true;
    });
  });
  var raw = JSON.stringify(m);
  if (raw.length > MAX_CELL) throw fail_('Module is too big for one cell; split it into two modules');
  var now = new Date().toISOString();
  withLock_(function () {
    var sh = sheet_('Modules', MODULE_HEADERS), values = allRows_(sh);
    var record = [m.id, m.status, m.title, raw, now].map(cellSafe_);
    record[0] = textCell_(m.id);
    for (var i = 0; i < values.length; i++) {
      if (idCell_(values[i][0]) === m.id) { sh.getRange(i + 2, 1, 1, record.length).setValues([record]); return; }
    }
    sh.appendRow(record);
  });
  return { saved: true, id: m.id };
}

function actMaterials_(req, role) {
  var mv = materialsView_(role), out = { materials: mv.materials };
  if (role === 'admin') out.skippedMaterials = mv.skipped; // Jasper sees why a row isn't showing; Gordon never does
  return out;
}

/**
 * Gordon opened a material: record it. Admin preview opens are ignored (ok, nothing written).
 * Gordon can only record items he can see (live ones); anything else gets a friendly error.
 */
function actOpenedMaterial_(req, role) {
  var id = String(req.materialId == null ? '' : req.materialId).trim();
  if (!id || id.length > 64) throw fail_('That item could not be found. It may have been taken down.');
  if (role === 'admin') return { recorded: false };
  withLock_(function () {
    var t = readMaterialTable_(true);
    var hit = t.items.filter(function (m) { return m.id === id && m.status === 'live'; })[0];
    if (!hit) throw fail_('That item could not be found. It may have been taken down.');
    var now = new Date();
    if (!hit.firstOpened) setMaterialCell_(t, hit.row, 'firstOpened', now);
    setMaterialCell_(t, hit.row, 'lastOpened', now);
    setMaterialCell_(t, hit.row, 'openCount', hit.openCount + 1);
  });
  return { recorded: true };
}

// ---------------------------------------------------------------- materials storage

/**
 * The materials a role may see, sorted: numbered `order` first (lowest first), then the rest newest `added` first.
 * Gordon: status live only. Admin: everything except hidden, plus status / openCount / lastOpened.
 */
function materialsFor_(role) { return materialsView_(role).materials; }

/** {materials: as materialsFor_, skipped: [{row, title, reason}] rows left out of the tab}. */
function materialsView_(role) {
  var t = readMaterials_();
  var items = t.items.filter(function (m) {
    return role === 'admin' ? m.status !== 'hidden' : m.status === 'live';
  });
  items.sort(function (a, b) {
    var ao = a.order != null, bo = b.order != null;
    if (ao !== bo) return ao ? -1 : 1;
    if (ao && a.order !== b.order) return a.order - b.order;
    if (a.added !== b.added) return a.added < b.added ? 1 : -1; // "yyyy-mm-dd" sorts as text; blank goes last
    return a.row - b.row;
  });
  var list = items.map(function (m) {
    var out = { id: m.id, title: m.title, note: m.note, url: m.url, highlight: m.highlight, order: m.order,
      added: m.added, relatedModule: m.relatedModule, opened: !!m.firstOpened };
    if (m.firstOpened) out.firstOpened = m.firstOpened;
    if (role === 'admin') {
      out.status = m.status;
      out.openCount = m.openCount;
      if (m.lastOpened) out.lastOpened = m.lastOpened;
    }
    return out;
  });
  return { materials: list, skipped: t.skipped };
}

/**
 * Usable materials (title + https url), all statuses. Rows Jasper added without an id (or with a copied,
 * duplicate id) get a new id written back, and a blank `added` is filled with today, under the lock.
 */
function readMaterials_() {
  var t = readMaterialTable_(false);
  if (!t.needsIds) return t;
  return withLock_(function () { return readMaterialTable_(true); }); // re-read inside the lock, then fix
}

/**
 * Reads the Materials tab (creating it if missing). Columns are found by header name, so Jasper can reorder
 * them or type "Related module" instead of "relatedModule". With fix=true (caller holds the lock) missing
 * back-end columns are added and missing ids / added dates are written back.
 * A row that gets a new id (blank, or a copied duplicate) also has firstOpened / lastOpened / openCount cleared,
 * so a copy doesn't inherit the original's "Opened" record. With duplicates the earliest row (sheet order) keeps
 * the id. Rows left out are listed in `skipped` ({row, title, reason}) for Jasper.
 * Returns {sheet, cols:{name: 1-based column}, items:[parsed row], needsIds, skipped}.
 */
function readMaterialTable_(fix) {
  var sh = sheet_('Materials', MATERIAL_HEADERS);
  var cols = materialColumns_(sh, fix);
  var tz = Session.getScriptTimeZone();
  var get = function (r, name) { return cols[name] ? r[cols[name] - 1] : ''; };
  var items = [], seen = Object.create(null), needsIds = false, skipped = []; // no prototype: an id may be "constructor"
  var missing = ['title', 'url'].filter(function (name) { return !cols[name]; });
  allRows_(sh).forEach(function (r, i) {
    if (r.every(function (v) { return v === false || cellText_(v) === ''; })) return; // empty row (unticked boxes too)
    var rawAdded = get(r, 'added');
    var m = {
      row: i + 2,
      id: idCell_(get(r, 'id')).trim().slice(0, 64),
      title: cellText_(get(r, 'title')),
      note: cellText_(get(r, 'note')),
      url: cellText_(get(r, 'url')),
      highlight: yesCell_(get(r, 'highlight')),
      status: materialStatus_(get(r, 'status')),
      order: numberCell_(get(r, 'order')),
      added: dateCell_(get(r, 'added'), tz),
      relatedModule: moduleIdCell_(get(r, 'relatedModule')),
      firstOpened: timeCell_(get(r, 'firstOpened')),
      lastOpened: timeCell_(get(r, 'lastOpened')),
      openCount: Math.max(0, Math.floor(numberCell_(get(r, 'openCount')) || 0))
    };
    // Untrusted values: skip half-filled rows and non-https links, and tell Jasper why.
    var reason = missing.length ? "header '" + missing[0] + "' not found"
      : !m.title ? 'no title'
      : !m.url ? 'no link'
      : !/^https:\/\//i.test(m.url) ? 'link must start with https://'
      : !isSafeUrl_(m.url) ? 'link has a space or a character that isn\'t allowed (" \' < >)' : '';
    if (reason) {
      if (m.status !== 'hidden') skipped.push({ row: m.row, title: m.title.slice(0, 80), reason: reason });
      return;
    }
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(m.relatedModule)) m.relatedModule = '';
    if (!m.id || seen[m.id]) {
      needsIds = true;
      if (!fix) return;
      m.id = newMaterialId_(seen);
      sh.getRange(m.row, cols.id).setValue(m.id);
      // A copied row starts fresh: it must not inherit the original's open record.
      ['firstOpened', 'lastOpened', 'openCount'].forEach(function (name) {
        if (cols[name] && cellText_(get(r, name)) !== '') sh.getRange(m.row, cols[name]).setValue('');
      });
      m.firstOpened = ''; m.lastOpened = ''; m.openCount = 0;
      // Fill today only if the cell is truly blank: never overwrite something Jasper typed.
      if (cellText_(rawAdded) === '' && !isDate_(rawAdded)) {
        m.added = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
        sh.getRange(m.row, cols.added).setValue(m.added); // Sheets shows it as a date
      }
    }
    seen[m.id] = true;
    items.push(m);
  });
  return { sheet: sh, cols: cols, items: items, needsIds: needsIds, skipped: skipped };
}

/** A questionnaire id as Jasper might type it: "Brand Feedback" -> "brand-feedback". */
function moduleIdCell_(v) {
  return idCell_(v).trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/** Maps each Materials header to its 1-based column. With fix=true, appends any missing header on the right. */
function materialColumns_(sh, fix) {
  var norm = function (h) { return String(h == null ? '' : h).toLowerCase().replace(/[^a-z]/g, ''); };
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var header = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var found = Object.create(null);
  header.forEach(function (h, i) { var k = norm(h); if (k && !found[k]) found[k] = i + 1; });
  var cols = {};
  MATERIAL_HEADERS.forEach(function (name) {
    var c = found[norm(name)];
    if (!c && fix) {
      c = ++lastCol;
      sh.getRange(1, c).setValue(name).setFontWeight('bold');
    }
    if (c) cols[name] = c;
  });
  return cols;
}

/** Writes one back-end cell of a Materials row (the caller holds the lock). */
function setMaterialCell_(t, row, name, value) { t.sheet.getRange(row, t.cols[name]).setValue(value); }

/** A short id not used yet, e.g. "m3f9a1c". */
function newMaterialId_(seen) {
  var id;
  do { id = 'm' + Utilities.getUuid().replace(/-/g, '').slice(0, 6).toLowerCase(); } while (seen[id]);
  return id;
}

/** Only plain https:// links are served (no http, javascript:, spaces or quotes). */
function isSafeUrl_(url) { return /^https:\/\/[^\s"'<>]+$/i.test(url) && url.length <= 2000; }

function cellText_(v) { return v == null ? '' : String(v).replace(/^'/, '').trim(); }

/** Yes / Y / TRUE / 1 / ticked checkbox = true; anything else (No, blank) = false. */
function yesCell_(v) {
  if (v === true) return true;
  return ['yes', 'y', 'true', '1', 'x', '✓', '✔'].indexOf(String(v == null ? '' : v).trim().toLowerCase()) >= 0;
}

/** live / draft / hidden; blank = live; anything unexpected is treated as draft (shown to Jasper only). */
function materialStatus_(v) {
  var s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s || s === 'live') return 'live';
  if (s === 'hidden' || s === 'hide') return 'hidden';
  return 'draft';
}

/** A number (or numeric text), else null. */
function numberCell_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  var s = String(v == null ? '' : v).trim();
  if (!s || !isFinite(Number(s))) return null;
  return Number(s);
}

function isDate_(v) { return Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime()); }

/**
 * A date cell (Date or typed text such as 2026-12-13, 13/12/2026 or 13 Dec 2026) as "yyyy-mm-dd", or "".
 * Day/month order is Australian (13/12/2026). Text without a year (e.g. "Dec 13") is not guessed: "".
 */
function dateCell_(v, tz) {
  if (isDate_(v)) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  var s = String(v == null ? '' : v).trim(), m;
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var ymd = function (y, mo, d) {
    if (y < 100) y += 2000;
    var dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return ''; // e.g. 31/02
    return y + '-' + pad(mo) + '-' + pad(d);
  };
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return ymd(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2}|\d{4})$/))) return ymd(+m[3], +m[2], +m[1]); // Australian d/m/y
  // Month names ("13 Dec 2026", "December 13, 2026") only with a 4-digit year: Date.parse("Dec 13") would be 2001.
  var mon = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  if ((m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})$/i)) && mon[m[2].toLowerCase()])
    return ymd(+m[3], mon[m[2].toLowerCase()], +m[1]);
  if ((m = s.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i)) && mon[m[1].toLowerCase()])
    return ymd(+m[3], mon[m[1].toLowerCase()], +m[2]);
  return '';
}

/** A timestamp cell (Date or text) as an ISO string, or "". */
function timeCell_(v) {
  if (isDate_(v)) return v.toISOString();
  var s = String(v == null ? '' : v).trim();
  var t = /^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s) : NaN;
  return isNaN(t) ? '' : new Date(t).toISOString();
}

// ---------------------------------------------------------------- modules and answers storage

/** All modules from the Modules tab, in sheet order, as parsed JSON (status column wins). */
function readModules_() {
  var out = [];
  allRows_(sheet_('Modules', MODULE_HEADERS)).forEach(function (r) {
    if (!r[0] || !r[3]) return;
    try { var m = JSON.parse(r[3]); m.status = String(r[1] || m.status || 'draft'); out.push(m); }
    catch (err) { console.error('Bad module JSON for ' + r[0]); }
  });
  return out;
}

function visibleModules_(role) {
  return readModules_().filter(function (m) { return role === 'admin' || m.status === 'live'; });
}

function getVisibleModule_(id, role) {
  var hits = visibleModules_(role).filter(function (m) { return m.id === String(id || ''); });
  if (!hits.length) throw fail_('Module not found');
  return hits[0];
}

/** Flat list of {section, question} for a module. */
function questionsOf_(m) {
  var out = [];
  (m.sections || []).forEach(function (s) {
    (s.questions || []).forEach(function (q) { out.push({ section: s, question: q }); });
  });
  return out;
}

function findQuestion_(m, questionId) {
  var hits = questionsOf_(m).filter(function (q) { return q.question.id === String(questionId || ''); });
  if (!hits.length) throw fail_('Question not found');
  return hits[0];
}

/**
 * Latest answer per (moduleId, questionId): the most recent row wins (rows are appended in time order).
 * Returns {key: Answer}, or with detail=true {key: {answer, versions, moduleId, questionId, sectionTitle, prompt, type}}.
 */
function latestAnswers_(detail) {
  var out = {};
  allRows_(sheet_('Answers', ANSWER_HEADERS)).forEach(function (r) {
    var a;
    try { a = JSON.parse(r[14]); } catch (err) { return; }
    var mid = idCell_(r[1]), qid = idCell_(r[3]);
    var key = mid + '|' + qid;
    var prev = out[key];
    out[key] = { answer: a, versions: (prev ? prev.versions : 0) + 1, moduleId: mid,
      questionId: qid, sectionTitle: String(r[2] || ''), prompt: String(r[4] || ''), type: String(r[5] || '') };
  });
  if (!detail) Object.keys(out).forEach(function (k) { out[k] = out[k].answer; });
  return out;
}

function isAnswered_(a) {
  if (!a || a.skipped) return false;
  return !!((a.text && String(a.text).trim()) || (a.choices && a.choices.length) || (a.other && String(a.other).trim())
    || a.rating != null || (a.media && a.media.length));
}

/** Keeps only the known Answer fields, with the right types. */
function cleanAnswer_(a) {
  if (!a || typeof a !== 'object') throw fail_('No answer given');
  var out = {};
  if (a.text != null) out.text = String(a.text);
  if (Array.isArray(a.choices)) out.choices = a.choices.map(String);
  if (a.other != null) out.other = String(a.other);
  if (a.rating != null && a.rating !== '') {
    var r = Number(a.rating);
    if (!isFinite(r) || r < 1 || r > 5 || Math.round(r) !== r) throw fail_('Rating must be a whole number from 1 to 5');
    out.rating = r;
  }
  if (Array.isArray(a.media)) {
    // The link is always rebuilt from the Drive file id: links sent by the page are ignored.
    out.media = a.media.filter(function (x) { return x && /^[A-Za-z0-9_-]{1,200}$/.test(String(x.mediaId || '')); }).map(function (x) {
      var item = { mediaId: String(x.mediaId), kind: x.kind === 'photo' ? 'photo' : 'audio', url: driveUrl_(String(x.mediaId)) };
      if (x.transcript != null) item.transcript = String(x.transcript);
      if (x.durationSec != null && isFinite(Number(x.durationSec))) item.durationSec = Number(x.durationSec);
      return item;
    });
  }
  if (a['private'] != null) out['private'] = !!a['private'];
  if (a.skipped != null) out.skipped = !!a.skipped;
  return out;
}

// ---------------------------------------------------------------- sheet and Drive helpers

function sheet_(name, headers) { return ensureSheet_(SpreadsheetApp.getActiveSpreadsheet(), name, headers); }

/** Gets a tab, creating it with a bold, frozen header row if it doesn't exist. */
function ensureSheet_(ss, name, headers) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Data rows (without the header) as a 2-D array. */
function allRows_(sh) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, sh.getLastColumn()).getValues();
}

function driveUrl_(fileId) { return 'https://drive.google.com/file/d/' + encodeURIComponent(fileId) + '/view'; }

/** An id written as text, so Sheets never turns e.g. "1-2" into a date or "007" into 7. */
function textCell_(id) { return "'" + String(id); }

/** Reads an id cell back (a leading apostrophe, if any, is not part of the id). */
function idCell_(v) { return String(v == null ? '' : v).replace(/^'/, ''); }

/** Stops typed text being treated as a formula, and trims to the cell limit. */
function cellSafe_(v) {
  if (typeof v !== 'string') return v;
  if (v.length > MAX_CELL) v = v.slice(0, MAX_CELL) + ' …';
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw fail_('The server is busy. Please try again in a moment.');
  try { return fn(); } finally {
    // Write everything out before another request can read the sheet.
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

/** The private Drive folder for recordings and photos (created on first use, remembered by id). */
function getMediaFolder_() {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty('MEDIA_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (err) { /* deleted: make a new one */ } }
  var folder = DriveApp.createFolder(MEDIA_FOLDER_NAME);
  props.setProperty('MEDIA_FOLDER_ID', folder.getId());
  return folder;
}

function slug_(s) { return String(s || 'x').replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 60); }

/** File extension for a mime type, using names OpenAI's transcription API accepts for audio. */
function extensionFor_(mime, kind) {
  var map = { 'audio/mp4': 'mp4', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'm4a', 'audio/webm': 'webm',
    'video/webm': 'webm', 'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
    'audio/wave': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'video/mp4': 'mp4',
    'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif',
    'image/webp': 'webp', 'image/gif': 'gif' };
  return map[mime] || (kind === 'audio' ? 'webm' : 'jpg');
}

// ---------------------------------------------------------------- transcription (OpenAI)

/**
 * Sends audio to OpenAI and returns {text, error?}. Never throws: a failed transcript must not lose the audio.
 * The multipart/form-data body is built by hand from bytes, which is what UrlFetchApp needs.
 */
function transcribe_(bytes, mime, ext) {
  var props = PropertiesService.getScriptProperties();
  var apiKey = props.getProperty('OPENAI_API_KEY');
  if (!apiKey) return { text: '' };
  var model = props.getProperty('TRANSCRIBE_MODEL') || DEFAULT_TRANSCRIBE_MODEL;
  try {
    var boundary = '----GordonsCorner' + Utilities.getUuid().replace(/-/g, '');
    var field = function (name, value) {
      return '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n';
    };
    var head = field('model', model) + field('language', 'en') + field('response_format', 'json') +
      '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="recording.' + ext + '"\r\n' +
      'Content-Type: ' + mime + '\r\n\r\n';
    var tail = '\r\n--' + boundary + '--\r\n';
    var payload = Utilities.newBlob(head).getBytes().concat(bytes, Utilities.newBlob(tail).getBytes());
    var res = UrlFetchApp.fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'post', contentType: 'multipart/form-data; boundary=' + boundary, payload: payload,
      headers: { Authorization: 'Bearer ' + apiKey }, muteHttpExceptions: true });
    var code = res.getResponseCode(), body = res.getContentText();
    if (code !== 200) {
      var detail = '';
      try { detail = JSON.parse(body).error.message; } catch (err) { detail = body.slice(0, 200); }
      console.error('Transcription failed (' + code + '): ' + detail);
      return { text: '', error: 'Transcription failed (' + code + '): ' + detail };
    }
    return { text: String(JSON.parse(body).text || '').trim() };
  } catch (err) {
    console.error('Transcription error: ' + err);
    return { text: '', error: 'Transcription error: ' + (err && err.message ? err.message : err) };
  }
}
