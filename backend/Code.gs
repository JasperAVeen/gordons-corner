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
 *   GET  ?action=answers&admin=KEY[&moduleId=ID] -> {modules:[full module json], answers:[Row]}
 *   POST {action:"saveModule", admin, module}  -> {saved:true, id}
 *   GET  ?action=ping&k=KEY               -> {role:"gordon"|"admin"}  (handy for checking a key)
 * POST bodies are sent as text/plain JSON strings (no CORS preflight). GET and POST share one router.
 *
 * Script Properties: GORDON_KEY, ADMIN_KEY, OPENAI_API_KEY (optional),
 * TRANSCRIBE_MODEL (optional, default gpt-4o-mini-transcribe), MEDIA_FOLDER_ID (set by setup()).
 */

var ANSWER_HEADERS = ['updatedAt', 'moduleId', 'sectionTitle', 'questionId', 'prompt', 'type', 'text',
  'choices', 'other', 'rating', 'transcript', 'mediaLinks', 'private', 'skipped', 'rawJson'];
var MODULE_HEADERS = ['id', 'status', 'title', 'json', 'updatedAt'];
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
      uploadMedia: actUploadMedia_, answers: actAnswers_, saveModule: actSaveModule_ };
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
  return { modules: modules, answers: rows };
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
  try { return fn(); } finally { lock.releaseLock(); }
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
