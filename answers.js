/* Gordon's Corner: Jasper's answers reader (answers.html?admin=KEY). */
(function () {
  'use strict';

  var api = window.GCApi;
  var root = document.getElementById('answers');
  var data = null;      // { modules, latest: { moduleId: { qid: {answer, row} } } }
  var selected = null;  // module id or '__all'

  function el(tag, props, kids) {
    var node = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (key) {
      var v = props[key];
      if (v == null || v === false) return;
      if (key === 'text') node.textContent = v;
      else if (key === 'className') node.className = v;
      else if (key.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(key.slice(2), v);
      else node.setAttribute(key, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) {
      if (c == null || c === false) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return String(iso);
    return d.toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function fmtDur(sec) {
    sec = Math.round(Number(sec) || 0);
    if (!sec) return '';
    return Math.floor(sec / 60) + ':' + ('0' + (sec % 60)).slice(-2);
  }
  // Only real web links (the Drive view links) are shown as links: never javascript:, data: and the like.
  function webLink(url) { return /^https:\/\//i.test(String(url || '')) ? String(url) : null; }

  // Gordon's own words, quoted in the Markdown so a line starting with #, -, > or ** stays plain text.
  function quote(text) {
    return String(text).replace(/\r\n?/g, '\n').split('\n').map(function (l) { return l.trim() ? '> ' + l : '>'; }).join('\n');
  }
  // A short piece of his words inside a line (e.g. "Other: ..."): one line, Markdown characters escaped.
  function inlineText(text) {
    return String(text).replace(/\s*\n\s*/g, ' ').replace(/([\\`*_#>\[\]<])/g, '\\$1');
  }

  function isTrue(v) { return v === true || v === 'TRUE' || v === 'true' || v === 1 || v === '1'; }

  // A row may carry the full Answer in rawJson; otherwise rebuild it from the columns.
  function rowToAnswer(row) {
    if (row.answer && typeof row.answer === 'object') { var b = Object.assign({}, row.answer); if (!b.updatedAt) b.updatedAt = row.updatedAt; return b; }
    if (row.rawJson) {
      try {
        var raw = typeof row.rawJson === 'string' ? JSON.parse(row.rawJson) : row.rawJson;
        if (raw && raw.answer && typeof raw.answer === 'object') raw = raw.answer;
        if (raw && typeof raw === 'object') { if (!raw.updatedAt) raw.updatedAt = row.updatedAt; return raw; }
      } catch (e) { /* fall through */ }
    }
    var a = { updatedAt: row.updatedAt };
    if (row.text) a.text = String(row.text);
    if (row.choices) a.choices = Array.isArray(row.choices) ? row.choices : String(row.choices).split(/\s*,\s*/).filter(Boolean);
    if (row.other) a.other = String(row.other);
    if (row.rating !== '' && row.rating != null) a.rating = Number(row.rating);
    var links = row.mediaLinks ? String(row.mediaLinks).split(/\s*[\n,]\s*/).filter(Boolean) : [];
    if (links.length) a.media = links.map(function (u, i) {
      return { url: u, kind: row.type === 'photo' ? 'photo' : 'audio', transcript: i === 0 ? (row.transcript || '') : '' };
    });
    else if (row.transcript) a.transcriptOnly = String(row.transcript);
    a['private'] = isTrue(row['private']);
    a.skipped = isTrue(row.skipped);
    return a;
  }

  function build(res) {
    var latest = {};
    (res.answers || []).forEach(function (row) {
      var mid = row.moduleId, qid = row.questionId;
      if (!mid || !qid) return;
      var a = rowToAnswer(row);
      latest[mid] = latest[mid] || {};
      var cur = latest[mid][qid];
      if (!cur || String(a.updatedAt || '') >= String(cur.answer.updatedAt || '')) latest[mid][qid] = { answer: a, row: row };
    });
    var modules = (res.modules || []).slice();
    // If the backend sent summaries without sections, rebuild structure from the rows.
    modules = modules.map(function (m) {
      if (m.sections) return m;
      var rows = (res.answers || []).filter(function (r) { return r.moduleId === m.id; });
      var secs = {}, order = [];
      rows.forEach(function (r) {
        var st = r.sectionTitle || 'Answers';
        if (!secs[st]) { secs[st] = { title: st, questions: [], seen: {} }; order.push(st); }
        if (!secs[st].seen[r.questionId]) { secs[st].seen[r.questionId] = 1; secs[st].questions.push({ id: r.questionId, prompt: r.prompt, type: r.type }); }
      });
      return Object.assign({}, m, { sections: order.map(function (t) { return secs[t]; }) });
    });
    Object.keys(latest).forEach(function (mid) {
      if (!modules.some(function (m) { return m.id === mid; })) {
        var qs = Object.keys(latest[mid]).map(function (qid) { var r = latest[mid][qid].row; return { id: qid, prompt: r.prompt || qid, type: r.type }; });
        modules.push({ id: mid, title: mid, sections: [{ title: 'Answers', questions: qs }] });
      }
    });
    return { modules: modules, latest: latest };
  }

  function countAnswered(m) {
    var n = 0, t = 0, lat = data.latest[m.id] || {};
    (m.sections || []).forEach(function (s) { (s.questions || []).forEach(function (q) {
      t++; var x = lat[q.id]; if (x && api.hasContent(x.answer)) n++;
    }); });
    return { n: n, t: t };
  }

  /* ---------------- Rendering ---------------- */

  function render() {
    root.innerHTML = '';
    var picker = el('div', { className: 'picker', role: 'tablist', 'aria-label': 'Choose a topic' });
    var opts = data.modules.map(function (m) {
      var c = countAnswered(m);
      return { id: m.id, label: m.title + ' (' + c.n + '/' + c.t + ')', status: m.status };
    });
    opts.push({ id: '__all', label: 'Everything' });
    opts.forEach(function (o) {
      picker.appendChild(el('button', { type: 'button', className: 'chip' + (o.id === selected ? ' is-on' : ''), role: 'tab',
        'aria-selected': o.id === selected ? 'true' : 'false', 'data-id': o.id,
        onclick: function () {
          selected = o.id; api.lsSet('gc_reader_sel', selected); render();
          // Keep keyboard focus on the chip just chosen (render() rebuilt the page).
          Array.prototype.forEach.call(root.querySelectorAll('.chip'), function (c) { if (c.getAttribute('data-id') === o.id) c.focus(); });
        } }, [
        o.label, o.status && o.status !== 'live' ? el('span', { className: 'tag tag-small', text: o.status }) : null
      ]));
    });

    var copyMsg = el('span', { className: 'copy-msg', role: 'status', 'aria-live': 'polite' });
    var hideUnanswered = api.lsGet('gc_reader_hide', false);
    var toggle = el('label', { className: 'check-inline' }, [
      el('input', { type: 'checkbox', id: 'hide-unanswered', checked: hideUnanswered ? true : null }),
      ' Hide unanswered'
    ]);
    toggle.querySelector('input').checked = !!hideUnanswered;
    toggle.querySelector('input').addEventListener('change', function (e) { api.lsSet('gc_reader_hide', e.target.checked); render(); });

    root.appendChild(el('header', { className: 'reader-head' }, [
      el('p', { className: 'brand', text: 'Gordon’s Corner' }),
      el('h1', { className: 'title', text: 'Gordon’s answers' }),
      picker,
      el('div', { className: 'toolbar' }, [
        el('button', { type: 'button', className: 'btn btn-primary btn-compact', id: 'copy-btn', 'aria-label': 'Copy all answers shown as Markdown text',
          onclick: function () { copyText(toMarkdown(), copyMsg); }, text: 'Copy all as text' }),
        el('button', { type: 'button', className: 'btn btn-secondary btn-compact', 'aria-label': 'Reload the latest answers', onclick: load, text: 'Refresh' }),
        toggle, copyMsg
      ])
    ]));

    var mods = selected === '__all' ? data.modules : data.modules.filter(function (m) { return m.id === selected; });
    mods.forEach(function (m) { root.appendChild(moduleView(m, hideUnanswered)); });
  }

  function moduleView(m, hideUnanswered) {
    var lat = data.latest[m.id] || {};
    var c = countAnswered(m);
    var box = el('section', { className: 'r-module' }, [
      el('h2', { className: 'r-module-title', text: m.title }),
      el('p', { className: 'muted', text: c.n + ' of ' + c.t + ' answered' + (m.status ? ' · ' + m.status : '') })
    ]);
    (m.sections || []).forEach(function (s) {
      var qs = (s.questions || []).filter(function (q) { return !hideUnanswered || (lat[q.id] && (api.hasContent(lat[q.id].answer) || lat[q.id].answer.skipped)); });
      if (!qs.length) return;
      var sec = el('div', { className: 'r-section' }, [el('h3', { className: 'r-section-title', text: s.title })]);
      qs.forEach(function (q) { sec.appendChild(questionView(q, lat[q.id] && lat[q.id].answer)); });
      box.appendChild(sec);
    });
    return box;
  }

  function questionView(q, a) {
    var card = el('article', { className: 'r-q' });
    var meta = el('div', { className: 'r-meta' }, [
      a && a['private'] ? el('span', { className: 'badge badge-private', text: 'Private: not for the brand' }) : null,
      a && a.skipped && !api.hasContent(a) ? el('span', { className: 'badge', text: 'Skipped' }) : null,
      a && a.updatedAt ? el('time', { className: 'muted', datetime: a.updatedAt, text: fmtDate(a.updatedAt) }) : null
    ]);
    card.appendChild(el('h4', { className: 'r-prompt', text: q.prompt || q.id }));
    card.appendChild(meta);
    if (!a || (!api.hasContent(a) && !a.transcriptOnly)) {
      if (!a || !a.skipped) card.appendChild(el('p', { className: 'muted', text: 'Not answered yet.' }));
      return card;
    }
    if (a.choices && a.choices.length) {
      var ul = el('ul', { className: 'r-choices' });
      a.choices.forEach(function (ch) {
        ul.appendChild(el('li', { text: ch === 'Other' && a.other ? 'Other: ' + a.other : ch }));
      });
      card.appendChild(ul);
    }
    if (a.other && (!a.choices || a.choices.indexOf('Other') < 0)) card.appendChild(el('p', { text: 'Other: ' + a.other }));
    if (typeof a.rating === 'number' && a.rating) card.appendChild(el('p', { className: 'r-rating', text: 'Rating: ' + a.rating + ' out of 5' }));
    if (a.text) card.appendChild(el('p', { className: 'r-text', text: a.text }));
    if (a.transcriptOnly) card.appendChild(el('p', { className: 'r-transcript', text: 'Transcript: ' + a.transcriptOnly }));

    var audioN = 0, photoN = 0;
    (a.media || []).forEach(function (m) {
      if (m.kind === 'photo') {
        photoN++;
        var src = api.playableSrc(m);
        card.appendChild(el('div', { className: 'r-media' }, [
          src ? el('img', { className: 'r-photo', src: src, alt: 'Photo ' + photoN + ' from Gordon' }) : null,
          webLink(m.url) ? el('a', { href: webLink(m.url), target: '_blank', rel: 'noopener noreferrer',
            'aria-label': 'Open photo ' + photoN + ' in Google Drive', text: 'Open photo ' + photoN }) : null
        ]));
      } else {
        audioN++;
        var asrc = api.playableSrc(m);
        var label = 'Recording ' + audioN + (m.durationSec ? ' (' + fmtDur(m.durationSec) + ')' : '');
        card.appendChild(el('div', { className: 'r-media' }, [
          el('p', { className: 'r-media-label', text: label }),
          asrc ? el('audio', { controls: true, preload: 'none', playsinline: true, src: asrc, 'aria-label': label }) : null,
          !asrc && webLink(m.url) ? el('a', { href: webLink(m.url), target: '_blank', rel: 'noopener noreferrer',
            'aria-label': 'Listen to recording ' + audioN + ' in Google Drive', text: 'Listen in Google Drive' }) : null,
          !asrc && /^demo:/.test(m.url || '') ? el('p', { className: 'muted', text: 'Demo recording no longer in this browser (too big to keep after a reload).' }) : null,
          m.transcript && (!a.text || a.text.indexOf(m.transcript) < 0)
            ? el('p', { className: 'r-transcript', text: 'Original transcript: ' + m.transcript }) : null
        ]));
      }
    });
    return card;
  }

  /* ---------------- Markdown export ---------------- */

  function answerMarkdown(a) {
    var out = [];
    if (!a || (!api.hasContent(a) && !a.transcriptOnly)) {
      out.push(a && a.skipped ? '_(Skipped)_' : '_(Not answered yet)_');
      return out;
    }
    if (a['private']) out.push('_Private: just between us, not for the brand._');
    if (a.choices && a.choices.length) out.push(a.choices.map(function (c) { return '- ' + (c === 'Other' && a.other ? 'Other: ' + inlineText(a.other) : inlineText(c)); }).join('\n'));
    if (a.other && (!a.choices || a.choices.indexOf('Other') < 0)) out.push('Other: ' + inlineText(a.other));
    if (typeof a.rating === 'number' && a.rating) out.push('Rating: ' + a.rating + '/5');
    if (a.text && a.text.trim()) out.push(quote(a.text.trim()));
    if (a.transcriptOnly) out.push('Transcript:\n' + quote(a.transcriptOnly));
    var audioN = 0, photoN = 0;
    (a.media || []).forEach(function (m) {
      var link = webLink(m.url) ? ' ' + webLink(m.url) : '';
      if (m.kind === 'photo') { photoN++; out.push('Photo ' + photoN + ':' + (link || ' (demo photo)')); }
      else {
        audioN++;
        var line = 'Recording ' + audioN + (m.durationSec ? ' (' + fmtDur(m.durationSec) + ')' : '') + (link ? ':' + link : '');
        if (m.transcript && (!a.text || a.text.indexOf(m.transcript) < 0)) line += '\nOriginal transcript:\n' + quote(m.transcript);
        out.push(line);
      }
    });
    return out;
  }

  function toMarkdown() {
    var hide = api.lsGet('gc_reader_hide', false);
    var mods = selected === '__all' ? data.modules : data.modules.filter(function (m) { return m.id === selected; });
    var lines = ['# Gordon’s Corner: answers', '', 'Exported ' + fmtDate(new Date().toISOString()), ''];
    mods.forEach(function (m) {
      var lat = data.latest[m.id] || {};
      lines.push('## ' + m.title, '');
      (m.sections || []).forEach(function (s) {
        var qs = (s.questions || []).filter(function (q) { return !hide || (lat[q.id] && (api.hasContent(lat[q.id].answer) || lat[q.id].answer.skipped)); });
        if (!qs.length) return;
        lines.push('### ' + s.title, '');
        qs.forEach(function (q) {
          lines.push('**' + (q.prompt || q.id) + '**', '');
          answerMarkdown(lat[q.id] && lat[q.id].answer).forEach(function (p) { lines.push(p, ''); });
        });
      });
    });
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  function copyText(text, msg) {
    function done(ok) {
      msg.textContent = ok ? 'Copied ✓ Paste it into Claude.' : 'Couldn’t copy automatically. Select the text below and copy it.';
      if (!ok) showFallback(text);
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(legacyCopy(text)); });
    } else done(legacyCopy(text));
  }
  function legacyCopy(text) {
    var ta = el('textarea', { className: 'offscreen', readonly: true, 'aria-hidden': 'true' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
  function showFallback(text) {
    var ta = el('textarea', { className: 'field field-long', rows: '12', 'aria-label': 'All answers as text' });
    ta.value = text;
    root.insertBefore(ta, root.children[1] || null);
    ta.focus(); ta.select();
  }

  /* ---------------- Boot ---------------- */

  function load() {
    root.innerHTML = '';
    root.appendChild(el('p', { className: 'loading', role: 'status', text: 'Loading answers…' }));
    api.getAllAnswers().then(function (res) {
      data = build(res);
      var saved = api.lsGet('gc_reader_sel', null);
      if (!selected) selected = saved && (saved === '__all' || data.modules.some(function (m) { return m.id === saved; })) ? saved : (data.modules[0] ? data.modules[0].id : '__all');
      render();
    }, function (err) {
      root.innerHTML = '';
      root.appendChild(el('h1', { className: 'title', text: err.offline ? 'No connection' : 'Couldn’t load answers' }));
      root.appendChild(el('p', { className: 'lead', text: err.offline ? 'Check the internet connection and try again.'
        : err.notAllowed ? 'That admin key wasn’t accepted. Check that the link ends in ?admin= followed by the ADMIN_KEY from the script’s Script Properties.'
        : err.message }));
      root.appendChild(el('button', { type: 'button', className: 'btn btn-primary btn-compact', onclick: load, text: 'Try again' }));
    });
  }

  if (api.demo) {
    var tag = document.getElementById('mode-tag');
    tag.textContent = 'Demo mode'; tag.hidden = false;
  }
  if (!api.demo && !api.isAdmin()) {
    root.appendChild(el('h1', { className: 'title', text: 'Answers' }));
    root.appendChild(el('p', { className: 'lead', text: 'This page needs the admin link (answers.html?admin=…).' }));
  } else load();
})();
