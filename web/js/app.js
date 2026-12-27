/* ==========================================================================
   SpellChecked – browser side
   --------------------------------------------------------------------------
   This file ONLY handles the user interface: it sends the text to the C
   engine (POST /api/check) and draws whatever the engine answers.
   It contains no dictionary and no spelling logic.
   ========================================================================== */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (id) => `<svg class="ic"><use href="#i-${id}"/></svg>`;
  const nf = new Intl.NumberFormat('en-US');

  /* ---------------------------------------------------------------- state */
  const state = {
    issueLimit: 150,     // issue cards drawn so far (keeps huge texts fast)
    result: null,        // last JSON from the C engine
    resultText: '',      // the exact text that result belongs to
    errors: [],          // [{start, end, word, sug[]}] positions inside resultText
    picks: [],           // per mistake: the suggestion chosen for the Output pane (null = not fixed yet)
    touched: new Set(),  // mistakes the user fixed (counted as "Corrections made")
    carry: null,         // choices to keep when the same text is re-checked (Ignore / Add to dictionary)
    seq: 0,              // request counter, used to drop out-of-date answers
    online: false,
    popIndex: -1,
  };

  const el = {
    editor: $('#editor'), backdrop: $('#backdrop'),
    checkBtn: $('#checkBtn'), checkLabel: $('#checkLabel'), clearBtn: $('#clearBtn'),
    hint: $('#hint'), words: $('#wordCount'), chars: $('#charCount'),
    issues: $('#issues'), issuesTitle: $('#issuesTitle'), fixAll: $('#fixAllBtn'),
    pill: $('#enginePill'), pillText: $('#engineText'), warning: $('#engineWarning'),
    pop: $('#pop'), popWord: $('#popWord'), popChips: $('#popChips'),
    dash: $('#results'),
  };

  /* ------------------------------------------------------------- utilities */
  function toast(message, kind = 'ok') {
    const t = document.createElement('div');
    t.className = `toast ${kind}`;
    t.innerHTML = `${icon(kind === 'ok' ? 'check' : 'alert')}<span>${esc(message)}</span>`;
    $('#toasts').appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 350); }, 2600);
  }

  function animateNumber(node, to, decimals = 0, ms = 700) {
    const from = parseFloat(node.dataset.v || '0') || 0;
    node.dataset.v = to;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || from === to) {
      node.textContent = decimals ? to.toFixed(decimals) : nf.format(to);
      return;
    }
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / ms);
      const e = 1 - Math.pow(1 - p, 3);
      const v = from + (to - from) * e;
      node.textContent = decimals ? v.toFixed(decimals) : nf.format(Math.round(v));
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /* ----------------------------------------------------------- engine pill */
  let pingTimer = null;
  async function pingEngine() {
    try {
      const info = await Engine.init();
      state.online = true;
      el.pill.dataset.state = 'ok';
      el.pillText.textContent = (info.mode === 'wasm' ? 'C engine · WebAssembly · ' : 'C engine online · ') + `${nf.format(info.words)} words`;
      el.warning.hidden = true;
      clearInterval(pingTimer); pingTimer = null;
    } catch (_) {
      setOffline();
    }
  }
  function setOffline() {
    state.online = false;
    el.pill.dataset.state = 'down';
    el.pillText.textContent = 'C engine offline';
    el.warning.hidden = false;
    if (!pingTimer) pingTimer = setInterval(pingEngine, 4000);
  }

  /* --------------------------------------------------------------- editor */
  function autosize() {
    el.editor.style.height = 'auto';
    el.editor.style.height = el.editor.scrollHeight + 'px';
  }

  function updateCounts() {
    const t = el.editor.value;
    const w = t.trim() ? t.trim().split(/\s+/).length : 0;
    el.words.textContent = nf.format(w);
    el.chars.textContent = nf.format(t.length);
  }

  function renderBackdrop() {
    const text = el.editor.value;
    let html;
    if (state.errors.length && state.resultText === text) {
      let pos = 0;
      html = '';
      state.errors.forEach((e, i) => {
        html += esc(text.slice(pos, e.start)) + `<mark class="err" data-i="${i}">${esc(text.slice(e.start, e.end))}</mark>`;
        pos = e.end;
      });
      html += esc(text.slice(pos));
    } else {
      html = esc(text);
    }
    // zero-width space keeps the height identical when the text ends with a line break
    el.backdrop.innerHTML = html + '\u200b';
  }

  /* ---------------------------------------------------------- run a check */
  function setBusy(busy) {
    el.checkBtn.disabled = busy;
    el.checkBtn.firstElementChild.outerHTML = busy ? '<span class="spin"></span>' : icon('check');
    el.checkLabel.textContent = busy ? 'Checking…' : 'Check Spelling';
  }

  const TOUCH = window.matchMedia('(pointer: coarse)').matches;
  async function runCheck(manual) {
    const text = el.editor.value;

    if (!text.trim()) {
      if (manual) { toast('Type or paste some text first.', 'warn'); if (!TOUCH) el.editor.focus(); }
      resetResults();
      return false;
    }

    const seq = ++state.seq;
    setBusy(true);
    try {
      let data = await Engine.check(text);
      if (seq !== state.seq) return false;           // a newer check has started
      if (el.editor.value !== text) return false;    // the user kept typing

      data = refine(text, data);
      applyResult(text, data, manual);
      if (!state.online) pingEngine();
      if (manual) {
        toast(data.stats.errors === 0
          ? 'No spelling mistakes found.'
          : `${data.stats.errors} spelling ${data.stats.errors === 1 ? 'mistake' : 'mistakes'} found.`,
          data.stats.errors === 0 ? 'ok' : 'warn');
      }
      return true;
    } catch (err) {
      if (seq !== state.seq) return false;
      if (err.fromServer) {
        showHint(err.message, true);
        if (manual) toast(err.message, 'err');
      } else {
        setOffline();
        showHint('The C engine is not available.', true);
        if (manual) toast('The C engine could not be loaded.', 'err');
      }
      return false;
    } finally {
      if (seq === state.seq) setBusy(false);
    }
  }

  function showHint(msg, isError) {
    el.hint.classList.toggle('error', !!isError);
    el.hint.textContent = msg;
  }

  /* Words the engine flags but a spell checker should leave alone: parts of hyphenated or
     snake_case words, camelCase / mixed-case names (iPhone), text inside <tags>, handles and paths. */
  function refine(text, data) {
    const segs = [], keep = [];
    let pos = 0, carry = '', skipped = 0;
    for (const seg of data.segments) {
      const start = pos + seg.pre.length, end = start + seg.word.length;
      pos = end;
      const before = text[start - 1] || '', after = text[end] || '';
      const lt = text.lastIndexOf('<', start), gt = text.lastIndexOf('>', start);
      const inTag = lt > gt && text.indexOf('>', end) !== -1;
      const skip = /[-_@\/#]/.test(before) || /[-_@\/]/.test(after) && /[A-Za-z]/.test(text[end + 1] || '') ||
        /[a-z][A-Z]/.test(seg.word) || inTag;
      if (skip) { carry += seg.pre + seg.word; skipped++; continue; }
      segs.push({ ...seg, pre: carry + seg.pre });
      carry = '';
    }
    if (!skipped) return data;
    const st = data.stats, errors = st.errors - skipped;
    return { ...data, segments: segs, tail: carry + data.tail,
      stats: { ...st, errors, correct: st.correct + skipped, accuracy: st.words ? Math.round((1 - errors / st.words) * 1000) / 10 : 100 } };
  }

  function applyResult(text, data, manual) {
    // Rebuild positions from the segments the C engine returned.
    const errors = [];
    let pos = 0, rebuilt = '';
    for (const seg of data.segments) {
      pos += seg.pre.length;
      errors.push({ start: pos, end: pos + seg.word.length, word: seg.word, sug: seg.sug });
      pos += seg.word.length;
      rebuilt += seg.pre + seg.word;
    }
    rebuilt += data.tail;

    state.issueLimit = 150;
    state.result = data;
    state.resultText = text;
    state.errors = rebuilt === text ? errors : [];   // safety net: never highlight the wrong place
    // Check Spelling corrects the sentence in the Output pane: each mistake gets its best suggestion
    // (the user can then pick another one). The Input text is never changed.
    state.picks = data.segments.map((seg) => (seg.sug.length ? seg.sug[0] : null));
    state.touched = new Set();
    state.picks.forEach((p, i) => { if (p != null) state.touched.add(i); });
    if (state.carry && state.carry.text === text) {   // same text re-checked: keep the user's choices
      state.carry.items.forEach((it, start) => {
        const i = errors.findIndex((e) => e.start === start);
        if (i >= 0 && it.pick != null && errors[i].sug.includes(it.pick)) state.picks[i] = it.pick;
      });
    }
    state.carry = null;
    closePopover();
    renderBackdrop();
    renderIssues();
    renderDashboard(data, manual);
    renderOutput();
    el.issues.classList.remove('stale');
    showHint(`Checked ${nf.format(data.stats.words)} words in ${data.stats.ms.toFixed(1)} ms by the C engine` +
      (data.stats.skipped ? ` · suggestions skipped for ${nf.format(data.stats.skipped)} words (very large text)` : ''), false);
  }

  function resetResults() {
    state.seq++;
    state.result = null; state.resultText = ''; state.errors = [];
    state.picks = []; state.touched = new Set(); state.carry = null;
    closePopover();
    renderBackdrop();
    renderIssues();
    el.dash.hidden = true;
    ['wrongCount', 'rightCount', 'totalCount'].forEach((id) => { $('#' + id).textContent = '0'; });
    $('#fixedDoc').innerHTML = ''; $('#fixedDoc')._units = [];
    el.issues.classList.remove('stale');
    showHint('', false);
    setBusy(false);
  }

  /* ----------------------------------------------------------- side panel */
  function renderIssues() {
    const list = el.issues;
    list.innerHTML = '';
    const r = state.result;

    if (!r) {
      el.issuesTitle.textContent = 'Issues';
      el.fixAll.disabled = true;
      list.innerHTML = `<div class="empty">${icon('sparkles')}<b>Nothing checked yet</b>Paste some text and press <em>Check Spelling</em>. Mistakes and suggestions will appear here.</div>`;
      return;
    }
    if (r.stats.words === 0) {
      el.issuesTitle.textContent = 'No words';
      el.fixAll.disabled = true;
      list.innerHTML = `<div class="empty">${icon('alert')}<b>No words to check</b>The text has no checkable words (numbers, links and e-mail addresses are skipped).</div>`;
      return;
    }
    if (!state.errors.length) {
      el.issuesTitle.textContent = '0 Issues Found';
      el.fixAll.disabled = true;
      list.innerHTML = `<div class="empty clean">${icon('shield')}<b>All clear!</b>No spelling mistakes in ${nf.format(r.stats.words)} words.</div>`;
      return;
    }

    el.issuesTitle.textContent = `${nf.format(state.errors.length)} Issue${state.errors.length === 1 ? '' : 's'} Found`;
    el.fixAll.disabled = !state.errors.some((e) => e.sug.length);

    const frag = document.createDocumentFragment();
    const shown = Math.min(state.errors.length, state.issueLimit);
    state.errors.slice(0, shown).forEach((e, i) => {
      const card = document.createElement('div');
      card.className = 'issue';
      card.dataset.i = i;
      card.style.setProperty('--i', Math.min(i, 12));
      const chips = e.sug.length
        ? e.sug.map((s) => `<button class="chip${state.picks[i] === s ? ' on' : ''}" data-act="pick" data-s="${esc(s)}">${esc(s)}</button>`).join('')
        : '';
      card.innerHTML =
        `<button class="issue-word" data-act="goto" title="Show in text">${esc(e.word)}</button>` +
        (e.sug.length ? `<div class="chips">${chips}</div>` : `<div class="no-sug">No suggestions found</div>`) +
        `<div class="issue-actions"><button class="linkbtn" data-act="ignore">Ignore</button>` +
        `<button class="linkbtn" data-act="add">Add to dictionary</button></div>`;
      frag.appendChild(card);
    });
    if (shown < state.errors.length) {
      const more = document.createElement('div');
      more.className = 'issue more';
      more.innerHTML = `<button class="linkbtn" data-act="more">Show ${nf.format(Math.min(150, state.errors.length - shown))} more (${nf.format(state.errors.length - shown)} hidden)</button>`;
      frag.appendChild(more);
    }
    list.appendChild(frag);
  }

  /* ---------------------------------------------------- results dashboard */
  function renderDashboard(data, manual) {
    const s = data.stats;
    el.dash.hidden = false;
    animateNumber($('#stWords'), s.words);
    animateNumber($('#stErrors'), s.errors);
    animateNumber($('#stCorrect'), s.correct);
    animateNumber($('#stAccuracy'), s.accuracy, 1);
    $('#stBar').style.width = s.accuracy + '%';
    $('#engineNote').textContent =
      `Checked ${nf.format(s.words)} words in ${s.ms.toFixed(1)} ms. Every verdict and suggestion was produced by the C engine.`;
  }

  /* ------------------------------------------------------------ Output pane
     The Input text is never changed by a suggestion. Fixes are applied to the
     Output pane only: Check Spelling fills it with the corrected sentence (best suggestion
     for each mistake) and each suggestion the user picks replaces that word here. */
  function outputText() {
    const r = state.result;
    if (!r) return '';
    return r.segments.map((seg, i) => seg.pre + (state.picks[i] != null ? state.picks[i] : seg.word)).join('') + r.tail;
  }

  // plain text -> escaped HTML with every word in its own span (so single words can be animated)
  const words = (t) => esc(t).replace(/\S+/g, (w) => '<span class="w">' + w + '</span>');

  function renderOutput(flash = -1) {
    const r = state.result;
    const box = $('#fixedDoc');
    if (!r) { box.innerHTML = ''; box._units = []; return; }
    let html = '';
    r.segments.forEach((seg, i) => {
      html += words(seg.pre);
      const pick = state.picks[i];
      if (pick != null) {
        html += `<span class="fixed${i === flash ? ' flash' : ''}" data-i="${i}" title="was: ${esc(seg.word)}">${esc(pick)}</span>`;
      } else {
        html += `<span class="unfixed" data-i="${i}" title="no suggestion found">${esc(seg.word)}</span>`;
      }
    });
    box.innerHTML = html + words(r.tail);
    assembleText(box);

    $('#wrongCount').textContent = nf.format(r.stats.errors);
    $('#rightCount').textContent = nf.format(r.stats.correct);
    $('#totalCount').textContent = nf.format(r.stats.words);
    animateNumber($('#stFixed'), state.touched.size);
  }

  function syncIssueUI(i) {
    const card = el.issues.querySelector(`.issue[data-i="${i}"]`);
    if (!card) return;
    const pick = state.picks[i];
    card.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.s === pick));
  }

  /* ------------------------------------------------------------- popover */
  function openPopover(i) {
    const e = state.errors[i];
    const mark = el.backdrop.querySelector(`mark[data-i="${i}"]`);
    if (!e || !mark) return;
    closePopover();
    state.popIndex = i;
    mark.classList.add('active');

    el.popWord.textContent = e.word;
    el.popChips.innerHTML = e.sug.length
      ? e.sug.map((s) => `<button class="chip" data-s="${esc(s)}">${esc(s)}</button>`).join('')
      : '<span class="no-sug">No suggestions found</span>';

    el.pop.hidden = false;
    const r = mark.getBoundingClientRect();
    const w = el.pop.offsetWidth;
    let left = r.left + window.scrollX;
    left = Math.max(10, Math.min(left, window.scrollX + document.documentElement.clientWidth - w - 10));
    el.pop.style.left = left + 'px';
    el.pop.style.top = (r.bottom + window.scrollY + 8) + 'px';
  }

  function closePopover() {
    el.pop.hidden = true;
    state.popIndex = -1;
    el.backdrop.querySelectorAll('mark.active').forEach((m) => m.classList.remove('active'));
  }

  /* ------------------------------------------------------ editing actions */
  function applySuggestion(i, word) {
    const e = state.errors[i];
    if (!e || !state.result) return;
    closePopover();
    state.picks[i] = word;
    state.touched.add(i);
    renderOutput(i);
    syncIssueUI(i);
    toast(`Changed “${e.word}” to “${word}” in the output.`);
  }

  async function teachEngine(i, persist) {
    const e = state.errors[i];
    if (!e) return;
    closePopover();
    state.carry = {
      text: state.resultText,
      items: new Map(state.errors.map((x, k) => [x.start, { pick: state.picks[k] }])),
    };
    try {
      await Engine.addWord(e.word, persist);
      toast(persist ? `“${e.word}” added to your dictionary` : `Ignoring “${e.word}”`);
      runCheck(false);
    } catch (err) {
      toast(err.fromServer ? err.message : 'The C engine is not available.', 'err');
    }
  }

  function fixAll() {
    // apply the best suggestion to every mistake in the Output pane
    const fixable = [];
    state.errors.forEach((e, i) => { if (e.sug.length) fixable.push(i); });
    if (!state.result || !fixable.length) { toast('Nothing to fix.', 'warn'); return; }
    fixable.forEach((i) => { state.picks[i] = state.errors[i].sug[0]; state.touched.add(i); syncIssueUI(i); });
    renderOutput();
    toast(`Best suggestion applied to ${fixable.length} ${fixable.length === 1 ? 'word' : 'words'} in the output.`);
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) { /* fall through */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }

  /* ------------------------------------------------------------- wiring */
  el.editor.addEventListener('input', () => {
    autosize();
    updateCounts();
    closePopover();
    renderBackdrop();                       // underlines only show while the text matches the last check
    if (!el.editor.value.trim()) { resetResults(); return; }
    if (state.result && state.resultText !== el.editor.value) {
      showHint('The text has changed. Press Check Spelling to update the results.', false);
    }
  });

  $('#editorWrap').addEventListener('mousedown', (e) => {   // click the empty area = click in the editor
    if (e.target === el.editor) return;
    e.preventDefault();
    el.editor.focus();
    el.editor.setSelectionRange(el.editor.value.length, el.editor.value.length);
  });

  el.editor.addEventListener('click', () => {
    if (el.editor.selectionStart !== el.editor.selectionEnd) return;
    if (!state.errors.length || state.resultText !== el.editor.value) return;
    const pos = el.editor.selectionStart;
    const i = state.errors.findIndex((e) => pos >= e.start && pos <= e.end);
    if (i >= 0) openPopover(i); else closePopover();
  });

  el.editor.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopover();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePopover(); });
  document.addEventListener('mousedown', (e) => {
    if (!el.pop.hidden && !el.pop.contains(e.target) && e.target !== el.editor) closePopover();
  });
  window.addEventListener('resize', () => { autosize(); closePopover(); });

  el.pop.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) applySuggestion(state.popIndex, chip.dataset.s);
  });
  $('#popClose').addEventListener('click', closePopover);
  $('#popIgnore').addEventListener('click', () => teachEngine(state.popIndex, false));
  $('#popAdd').addEventListener('click', () => teachEngine(state.popIndex, true));

  el.issues.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'more') { state.issueLimit += 150; renderIssues(); return; }
    const i = +btn.closest('.issue').dataset.i;
    const err = state.errors[i];
    if (!err) return;
    switch (btn.dataset.act) {
      case 'pick': applySuggestion(i, btn.dataset.s); break;
      case 'ignore': teachEngine(i, false); break;
      case 'add': teachEngine(i, true); break;
      case 'goto': {
        el.editor.focus({ preventScroll: true });
        el.editor.setSelectionRange(err.start, err.end);
        const mark = el.backdrop.querySelector(`mark[data-i="${i}"]`);
        if (mark) {
          mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
          setTimeout(() => openPopover(i), 380);
        }
        break;
      }
    }
  });

  el.checkBtn.addEventListener('click', () => { if (TOUCH) el.editor.blur(); runCheck(true); });
  el.fixAll.addEventListener('click', fixAll);

  /* ---- particle text effects (Clear Text dissolves, the output terminal assembles) ---- */
  const REDUCED = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Draws the visible characters of `root` onto a canvas the size of `area` and returns them as coloured pixels.
  function rasterText(roots, area, maxChars) {
    roots = Array.isArray(roots) ? roots : [roots];
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const cv = document.createElement('canvas');
    cv.width = Math.ceil(area.width * dpr); cv.height = Math.ceil(area.height * dpr);
    const g = cv.getContext('2d', { willReadFrequently: true }); g.scale(dpr, dpr); g.textBaseline = 'middle';
    const rng = document.createRange(), nodes = [];
    roots.forEach((root) => { const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); for (let n = w.nextNode(); n; n = w.nextNode()) nodes.push(n); });
    let drawn = 0;
    for (const n of nodes) {
      if (drawn >= maxChars) break;
      const cs = getComputedStyle(n.parentElement);
      g.fillStyle = cs.color; g.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
      g.textBaseline = 'alphabetic'; const fba = g.measureText('M').fontBoundingBoxAscent;
      for (let i = 0; i < n.length && drawn < maxChars; i++) {
        const ch = n.data[i]; if (!ch.trim()) continue;
        rng.setStart(n, i); rng.setEnd(n, i + 1);
        const r = rng.getBoundingClientRect();
        if (r.bottom < area.top || r.top > area.bottom || r.right < area.left || r.left > area.right) continue;
        g.fillText(ch, Math.round((r.left - area.left) * dpr) / dpr, Math.round((r.top - area.top + fba) * dpr) / dpr); drawn++;
      }
    }
    const px = g.getImageData(0, 0, cv.width, cv.height).data, parts = [], step = 2;
    for (let y = 0; y < cv.height; y += step) for (let x = 0; x < cv.width; x += step) {
      const o = (y * cv.width + x) * 4, a = px[o + 3];
      if (a > 70) parts.push({ x: x / dpr, y: y / dpr, c: 'rgb(' + px[o] + ',' + px[o + 1] + ',' + px[o + 2] + ')', a: a / 255, nx: x / cv.width });
    }
    return { parts, dpr, w: area.width, h: area.height, cw: cv.width, ch: cv.height };
  }

  function overlayCanvas(host, left, top, ras) {
    const out = document.createElement('canvas');
    out.width = ras.cw; out.height = ras.ch;
    out.style.cssText = 'position:absolute;left:' + left + 'px;top:' + top + 'px;width:' + ras.w + 'px;height:' + ras.h + 'px;pointer-events:none;z-index:3';
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.appendChild(out);
    const c = out.getContext('2d'); c.scale(ras.dpr, ras.dpr);
    return { out, c };
  }

  function animate(ms, draw, done) {
    const t0 = performance.now();
    (function frame(now) { const t = Math.min(1, (now - t0) / ms); draw(t); if (t < 1) requestAnimationFrame(frame); else done(); })(t0);
  }

  // Clear Text: the text breaks into particles that drift away.
  function dissolveText() {
    if (!el.editor.value.trim() || REDUCED()) return;
    const wrap = el.editor.parentElement, wr = wrap.getBoundingClientRect();
    if (!wr.width || !wr.height) return;
    const ras = rasterText(el.backdrop, wr, 2500);
    if (!ras.parts.length) return;
    ras.parts.forEach((p) => { const ang = Math.random() * 6.283, sp = 14 + Math.random() * 60; p.vx = Math.cos(ang) * sp + 18; p.vy = Math.sin(ang) * sp - 22; p.d = p.nx * .4 + Math.random() * .15; });
    const { out, c } = overlayCanvas(wrap, 0, 0, ras);
    el.editor.classList.add('dissolving');   // keep the placeholder hidden until the particles are gone
    const u = 2 / ras.dpr;
    animate(950, (t) => {
      c.clearRect(0, 0, ras.w, ras.h);
      for (const p of ras.parts) {
        const k = Math.max(0, Math.min(1, (t - p.d) / (1 - p.d))), e = k * k;
        if (k >= 1) continue;
        c.globalAlpha = p.a * (1 - k); c.fillStyle = p.c;
        c.fillRect(p.x + p.vx * e * 2, p.y + p.vy * e * 2, u + k * .8, u + k * .8);
      }
      c.globalAlpha = 1;
    }, () => { out.remove(); el.editor.classList.remove('dissolving'); });
  }

  // Output terminal: words that are new or have moved are rebuilt from particles; unchanged words stay as they are.
  let assembling = null;
  function assembleText(box) {
    if (assembling) { assembling.cancel(); assembling = null; }
    const units = [...box.querySelectorAll('.w, .fixed, .unfixed')].filter((u) => !u.closest('.fixed, .unfixed') || u.matches('.fixed, .unfixed'));
    const br = box.getBoundingClientRect(), st = box.scrollTop;
    const info = units.map((u) => { const r = u.getBoundingClientRect(); return { el: u, t: u.textContent, x: r.left - br.left, y: r.top - br.top + st }; });
    const prev = (box._units || []).slice();
    box._units = info.map((i) => ({ t: i.t, x: i.x, y: i.y }));
    if (REDUCED() || !br.width || !br.height || !info.length) return;
    const changed = info.filter((i) => {          // same word at the same place as before -> no animation
      const k = prev.findIndex((p) => p.t === i.t && Math.abs(p.x - i.x) < 1 && Math.abs(p.y - i.y) < 1);
      if (k < 0) return true; prev.splice(k, 1); return false;
    });
    if (!changed.length) return;
    const area = { left: br.left, top: br.top, right: br.left + box.clientWidth, bottom: br.top + box.clientHeight, width: box.clientWidth, height: box.clientHeight };
    const hide = changed.map((i) => i.el);
    const ras = rasterText(hide, area, 3000);
    if (!ras.parts.length) return;
    ras.parts.forEach((p) => { const ang = Math.random() * 6.283, r = 12 + Math.random() * 46; p.sx = Math.cos(ang) * r; p.sy = Math.sin(ang) * r - 10; p.d = p.nx * .15 + Math.random() * .1; });
    const host = box.parentElement;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const hr = host.getBoundingClientRect(), { out, c } = overlayCanvas(host, br.left - hr.left - host.clientLeft, br.top - hr.top - host.clientTop, ras);
    hide.forEach((e) => e.classList.add('wh'));   // new words stay invisible until their particles arrive
    const u = 2 / ras.dpr;
    let stopped = false;
    const reveal = () => hide.forEach((e) => e.classList.remove('wh'));
    const finish = () => { out.remove(); assembling = null; };
    assembling = { cancel() { stopped = true; out.remove(); reveal(); } };
    animate(950, (t) => {
      if (stopped) return;
      c.clearRect(0, 0, ras.w, ras.h);
      for (const p of ras.parts) {
        const k = Math.max(0, Math.min(1, (t - p.d) / .75)), e = 1 - Math.pow(1 - k, 3), sz = u + (1 - e);
        let gx = p.x + p.sx * (1 - e) - (sz - u) / 2, gy = p.y + p.sy * (1 - e) - (sz - u) / 2;
        gx = Math.round(gx * ras.dpr) / ras.dpr; gy = Math.round(gy * ras.dpr) / ras.dpr;
        c.globalAlpha = p.a * Math.min(1, k * 2.5); c.fillStyle = p.c;
        c.fillRect(gx, gy, sz, sz);
      }
      c.globalAlpha = 1;
    }, () => { if (!stopped) setTimeout(finish, 380); });
    setTimeout(() => { if (!stopped) { reveal(); out.style.transition = 'opacity .38s ease'; out.style.opacity = '0'; } }, 800);
  }

  // Clear Text also dissolves whatever is in the output terminal, with the same effect.
  function dissolveOutput() {
    const box = $('#fixedDoc');
    if (assembling) { assembling.cancel(); assembling = null; }
    if (REDUCED() || !box.textContent.trim()) return;
    const br = box.getBoundingClientRect();
    if (!br.width || !br.height) return;
    const area = { left: br.left, top: br.top, right: br.left + box.clientWidth, bottom: br.top + box.clientHeight, width: box.clientWidth, height: box.clientHeight };
    const ras = rasterText(box, area, 3000);
    if (!ras.parts.length) return;
    ras.parts.forEach((p) => { const ang = Math.random() * 6.283, sp = 14 + Math.random() * 60; p.vx = Math.cos(ang) * sp + 18; p.vy = Math.sin(ang) * sp - 22; p.d = p.nx * .4 + Math.random() * .15; });
    const host = box.parentElement;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const hr = host.getBoundingClientRect(), { out, c } = overlayCanvas(host, br.left - hr.left - host.clientLeft, br.top - hr.top - host.clientTop, ras);
    box.dataset.dissolving = '1';   // keeps the empty-state hint hidden until the particles are gone
    const u = 2 / ras.dpr;
    animate(950, (t) => {
      c.clearRect(0, 0, ras.w, ras.h);
      for (const p of ras.parts) {
        const k = Math.max(0, Math.min(1, (t - p.d) / (1 - p.d))), e = k * k;
        if (k >= 1) continue;
        c.globalAlpha = p.a * (1 - k); c.fillStyle = p.c;
        c.fillRect(p.x + p.vx * e * 2, p.y + p.vy * e * 2, u + k * .8, u + k * .8);
      }
      c.globalAlpha = 1;
    }, () => { out.remove(); delete box.dataset.dissolving; });
  }

  // Keeps a box at its current height while its text dissolves, then lets it shrink smoothly.
  function holdHeight(node, ms) {
    const h = node.offsetHeight;
    node.style.minHeight = h + 'px';
    setTimeout(() => {
      node.style.minHeight = '';
      const natural = node.offsetHeight, rest = getComputedStyle(node).minHeight;   // where it settles by itself
      if (natural >= h) return;
      node.style.minHeight = h + 'px';
      void node.offsetHeight;                                   // start the transition from the old height
      node.style.transition = 'min-height .7s cubic-bezier(.4, 0, .2, 1)';
      node.style.minHeight = rest;
      setTimeout(() => { node.style.minHeight = node.style.transition = ''; }, 740);
    }, ms);
  }

  el.clearBtn.addEventListener('click', () => {
    if (!REDUCED() && (el.editor.value.trim() || $('#fixedDoc').textContent.trim())) {
      holdHeight(el.editor.parentElement, 1000);
      holdHeight($('#fixedDoc'), 1000);
    }
    dissolveText();
    dissolveOutput();
    let ok = false;
    if (!TOUCH) {                                     // on phones focusing the box would pop the keyboard up
      el.editor.focus();
      el.editor.select();
      try { ok = document.execCommand('delete'); } catch (_) { ok = false; }
    }
    if (!ok) { el.editor.value = ''; el.editor.dispatchEvent(new Event('input', { bubbles: true })); }
    resetResults();
    updateCounts(); autosize();
  });


  $('#copyBtn').addEventListener('click', async () => {
    if (!state.result) return;
    toast(await copyText(outputText()) ? 'Corrected text copied.' : 'Copy failed – select the text and press Ctrl+C.', 'ok');
  });

  /* ------------------------------------------------ Levenshtein explorer */
  async function runLevenshtein(a, b) {
    const result = $('#levResult'), table = $('#levTable');
    try {
      const d = await Engine.distance(a, b);
      const path = new Set(d.path.map((p) => p.join(',')));
      const la = d.a.length, lb = d.b.length;
      let html = '<tr><th></th><th>ε</th>' + [...d.b].map((c) => `<th>${esc(c)}</th>`).join('') + '</tr>';
      d.matrix.forEach((row, i) => {
        html += `<tr><th>${i === 0 ? 'ε' : esc(d.a[i - 1])}</th>` + row.map((v, j) => {
          const cls = (i === la && j === lb) ? 'final' : (path.has(i + ',' + j) ? 'path' : '');
          return `<td class="${cls}">${v}</td>`;
        }).join('') + '</tr>';
      });
      table.innerHTML = html;
      result.innerHTML = `<div class="big grad">${d.distance}</div><small>edit${d.distance === 1 ? '' : 's'} needed to turn “${esc(d.a)}” into “${esc(d.b)}”</small>`;
    } catch (err) {
      table.innerHTML = '';
      result.innerHTML = `<div class="err">${esc(err.fromServer ? err.message : 'The C engine is not available.')}</div>`;
    }
  }
  $('#levForm').addEventListener('submit', (e) => {
    e.preventDefault();
    runLevenshtein($('#levA').value.trim(), $('#levB').value.trim());
  });
  $('#levExamples').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    $('#levA').value = b.dataset.a; $('#levB').value = b.dataset.b;
    runLevenshtein(b.dataset.a, b.dataset.b);
  });

  /* ---------------------------------------------- navigation & animations */
  const navLinks = $('#navLinks'), navToggle = $('#navToggle');
  navToggle.addEventListener('click', () => {
    const open = navLinks.classList.toggle('open');
    navToggle.setAttribute('aria-expanded', open);
  });
  navLinks.addEventListener('click', (e) => {
    if (e.target.closest('a')) { navLinks.classList.remove('open'); navToggle.setAttribute('aria-expanded', false); }
  });

  // highlight the nav link of the section that is on screen
  const navMap = {};
  $$('[data-nav]').forEach((a) => { navMap[a.dataset.nav] = a; });
  const sectionIds = ['home', 'features', 'how', 'about'];
  if ('IntersectionObserver' in window) {
    const spy = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        Object.values(navMap).forEach((a) => a.classList.remove('active'));
        const id = en.target.id === 'checker' || en.target.id === 'results' ? 'home' : en.target.id;
        if (navMap[id]) navMap[id].classList.add('active');
      });
    }, { rootMargin: '-45% 0px -50% 0px' });
    [...sectionIds, 'checker', 'results'].forEach((id) => { const s = document.getElementById(id); if (s) spy.observe(s); });

    // reveal on scroll (with a small stagger inside grids)
    $$('.cards, .steps').forEach((grid) => $$('.reveal', grid).forEach((n, i) => n.style.setProperty('--rd', (i % 3) * 90 + 'ms')));
    const rev = new IntersectionObserver((entries) => {
      entries.forEach((en) => { if (en.isIntersecting) { en.target.classList.add('in'); rev.unobserve(en.target); } });
    }, { threshold: .12 });
    $$('.reveal').forEach((n) => rev.observe(n));
  } else {
    $$('.reveal').forEach((n) => n.classList.add('in'));
  }

  // Hover light: a soft glow follows the pointer everywhere, and glass panes light up where it touches them.
  if (matchMedia('(hover: hover) and (pointer: fine)').matches && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const glow = document.createElement('div');
    glow.className = 'cursor-glow';
    glow.setAttribute('aria-hidden', 'true');
    document.body.appendChild(glow);
    const SPOT = '.glass, .fcard, .step, .stat, .explorer, .arch, .issue, .footer-card, .nav';
    let px = 0, py = 0, raf = 0, target = null;
    const release = () => {
      if (target) { target.style.removeProperty('--mx'); target.style.removeProperty('--my'); target = null; }
    };
    const frame = () => {
      raf = 0;
      glow.style.transform = `translate3d(${px}px, ${py}px, 0)`;
      if (target) {
        const r = target.getBoundingClientRect();
        target.style.setProperty('--mx', (px - r.left) + 'px');
        target.style.setProperty('--my', (py - r.top) + 'px');
      }
    };
    document.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      px = e.clientX; py = e.clientY;
      glow.classList.add('on');
      const t = e.target.closest ? e.target.closest(SPOT) : null;
      if (t !== target) { release(); target = t; }
      if (!raf) raf = requestAnimationFrame(frame);
    }, { passive: true });
    document.documentElement.addEventListener('pointerleave', () => { glow.classList.remove('on'); release(); });
  }

  // Glass refraction: the page behind the top bar and the phone menu bends inwards along the whole rim.
  // The displacement map is drawn per element at its real size (so the rim is the same width on every side)
  // and needs SVG filters inside backdrop-filter, which only Chromium supports.
  (function refraction() {
    if (!document.documentElement.classList.contains('refract')) { document.documentElement.classList.add('glass-ready'); return; }   // other browsers and low-power devices keep the plain blur
    function makeMap(w, h, radius, rim) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d'), img = ctx.createImageData(w, h), px = img.data;
      const hw = w / 2, hh = h / 2, r = Math.min(radius, hw, hh);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const dx = x + .5 - hw, dy = y + .5 - hh, sx = dx < 0 ? -1 : 1, sy = dy < 0 ? -1 : 1;
        const qx = Math.abs(dx) - (hw - r), qy = Math.abs(dy) - (hh - r);
        let nx, ny, inside;
        if (qx > 0 && qy > 0) { const l = Math.hypot(qx, qy) || 1; nx = sx * qx / l; ny = sy * qy / l; inside = r - l; }
        else if (qx > qy) { nx = sx; ny = 0; inside = r - qx; }
        else { nx = 0; ny = sy; inside = r - qy; }
        const d = Math.max(inside, 0);
        const m = Math.exp(-d / rim);                    // 1 at the edge, fading smoothly inwards
        const i = (y * w + x) * 4;
        px[i] = 128 - 127 * nx * m; px[i + 1] = 128 - 127 * ny * m; px[i + 2] = 128; px[i + 3] = 255;   // pull from the inside
      }
      ctx.putImageData(img, 0, 0);
      return c.toDataURL();
    }
    function track(sel, imgId, radius, rim) {
      const box = document.querySelector(sel), feImg = document.getElementById(imgId);
      if (!box || !feImg) return;
      let last = '';
      const build = () => {
        const w = Math.round(box.offsetWidth), h = Math.round(box.offsetHeight);
        if (!w || !h || last === w + 'x' + h) return;
        last = w + 'x' + h;
        feImg.setAttribute('href', makeMap(w, h, radius, rim));
      };
      build();
      if (window.ResizeObserver) new ResizeObserver(build).observe(box);
      window.addEventListener('resize', build);
    }
    const nav = document.querySelector('.nav');
    track('.nav', 'navMap', 22, 16);
    track('#navLinks', 'menuMap', 22, 16);
    // every glass box gets its own filter + rim map (drawn at quarter size and stretched, which is cheap and smooth)
    const defs = document.querySelector('svg[aria-hidden="true"]');
    let n = 0; const pending = []; let first = false;
    document.querySelectorAll('.glass, .fcard, .step, .stat:not(.accent), .explorer, .arch, .footer-card').forEach((box) => {
      if (!defs) return;
      const id = 'rf-' + (n++);
      defs.insertAdjacentHTML('beforeend', `<filter id="${id}" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feImage preserveAspectRatio="none" result="map"/><feDisplacementMap in="SourceGraphic" in2="map" scale="8" xChannelSelector="R" yChannelSelector="G"/></filter>`);
      const fe = defs.querySelector('#' + id + ' feImage');
      let last = '';
      const build = () => {
        const w = box.offsetWidth, h = box.offsetHeight;
        if (!w || !h || last === w + 'x' + h) return;
        last = w + 'x' + h;
        const url = makeMap(Math.max(4, Math.round(w / 4)), Math.max(4, Math.round(h / 4)), 5.5, 4);
        fe.setAttribute('href', url);
        if (!first) { const im = new Image(); im.src = url; pending.push(im.decode ? im.decode().catch(() => {}) : Promise.resolve()); }
      };
      build();
      if (window.ResizeObserver) new ResizeObserver(build).observe(box);
      box.style.setProperty('--rf', 'url(#' + id + ')');
    });
    document.documentElement.classList.add('refract');
    first = true;
    Promise.all(pending).then(() => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => document.documentElement.classList.add('glass-ready'), 600))));
  })();

  /* ---------------------------------------------------------------- boot */
  renderIssues();
  updateCounts();
  autosize();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(autosize);
  pingEngine().then(() => { if (state.online) runLevenshtein('kitten', 'sitting'); });
})();

/* Theme control: one button that cycles Auto -> Light -> Dark -> Auto.
   - Auto (default) follows the device setting and changes live when the device switches.
   - Light and Dark are saved in localStorage ('theme'); Auto stores nothing.
   - The saved choice is applied before first paint by the inline script in <head>;
     this file only wires up the button and keeps Auto in sync with the system. */
(function () {
  'use strict';
  var root = document.documentElement;
  var btn = document.getElementById('themeSwitch');
  var meta = document.querySelector('meta[name="theme-color"]');
  if (!btn) return;

  var ORDER = ['auto', 'light', 'dark'];
  var INFO = {
    auto:  { label: 'Auto',  icon: '#i-monitor', name: 'Auto (matches your device)' },
    light: { label: 'Light', icon: '#i-sun',     name: 'Light' },
    dark:  { label: 'Dark',  icon: '#i-moon',    name: 'Dark' }
  };
  var useEl = btn.querySelector('use');
  var labelEl = btn.querySelector('.theme-label');
  var query = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  var mode = ORDER.indexOf(root.dataset.themeMode) > -1 ? root.dataset.themeMode : 'auto';

  function resolve(m) {
    if (m === 'light' || m === 'dark') return m;
    return query && query.matches ? 'light' : 'dark';
  }

  function paint() {
    var theme = resolve(mode);
    var next = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    root.dataset.theme = theme;
    root.dataset.themeMode = mode;
    btn.dataset.mode = mode;
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f4f5fc' : '#000000');
  }

  // the button's own icon, label and tooltip (changed separately so they can fade)
  function paintBtn() {
    var theme = resolve(mode);
    var next = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    if (useEl) useEl.setAttribute('href', INFO[mode === 'auto' ? theme : mode].icon);
    if (labelEl) labelEl.textContent = INFO[mode].label;
    var text = 'Theme: ' + INFO[mode].name + '. Switch to ' + INFO[next].name + '.';
    btn.setAttribute('aria-label', text);
    btn.setAttribute('title', text);
  }

  // Smooth change: cross-fade the whole page (View Transitions), else fade colours with CSS.
  function smooth(fn) {
    var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || resolve(mode) === root.dataset.theme) { fn(); return; }
    if (document.startViewTransition) { document.startViewTransition(fn); return; }
    root.classList.add('theme-fade');
    fn();
    setTimeout(function () { root.classList.remove('theme-fade'); }, 700);
  }


  /* Particle swap: the old icon + text break into particles and scatter, the new ones
     are rebuilt from particles. Same animation on every switch. */
  var pcv = null, pctx = null, pbusy = false;
  function sample(iconId, textOnly) {                      // -> Promise of {parts, w, h, ox, oy} for what the button shows now
    var b = btn.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 3);
    var ic = btn.querySelector('.ic').getBoundingClientRect(), lb = labelEl.getBoundingClientRect();
    var cs = getComputedStyle(btn), lcs = getComputedStyle(labelEl);
    var c = document.createElement('canvas'); c.width = Math.ceil(b.width * dpr); c.height = Math.ceil(b.height * dpr);
    var g = c.getContext('2d'); g.scale(dpr, dpr);
    g.fillStyle = lcs.color; g.font = lcs.fontWeight + ' ' + lcs.fontSize + ' ' + lcs.fontFamily; g.textBaseline = 'alphabetic';
    // the real baseline of the label, read from a zero-size probe sitting on it, then snapped to a device pixel like the browser does
    var probe = document.createElement('i'); probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
    labelEl.appendChild(probe); var base = probe.getBoundingClientRect().bottom; labelEl.removeChild(probe);
    var baseY = Math.round((base - b.top) * dpr) / dpr, baseX = Math.round((lb.left - b.left) * dpr) / dpr;
    g.fillText(labelEl.textContent, baseX, baseY);
    var sym = textOnly ? null : document.querySelector(iconId), svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="' + cs.color + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (sym ? sym.innerHTML : '') + '</svg>';
    return new Promise(function (res) {
      var img = new Image();
      img.onload = function () {
        if (!textOnly) g.drawImage(img, ic.left - b.left, ic.top - b.top, ic.width, ic.height);
        var px = g.getImageData(0, 0, c.width, c.height).data, parts = [], step = 1;
        for (var y = 0; y < c.height; y += step) for (var x = 0; x < c.width; x += step) {
          var a = px[(y * c.width + x) * 4 + 3];
          if (a > 12) parts.push({ x: x / dpr, y: y / dpr, a: a / 255, u: 1 / dpr });
        }
        res({ parts: parts, w: b.width, h: b.height, color: lcs.color });
      };
      img.onerror = function () { res({ parts: [], w: b.width, h: b.height, color: lcs.color }); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }
  btn._sample = sample;   // used by the layout checks
  function ensureCanvas(w, h) {
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (!pcv) { pcv = document.createElement('canvas'); pcv.className = 'theme-particles'; pcv.setAttribute('aria-hidden', 'true'); btn.appendChild(pcv); pctx = pcv.getContext('2d'); }
    pcv.width = Math.ceil(w * dpr); pcv.height = Math.ceil(h * dpr); pcv.style.width = w + 'px'; pcv.style.height = h + 'px';
    pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function run(ms, draw) {
    return new Promise(function (res) {
      var t0 = performance.now();
      (function f(now) { var t = Math.min(1, (now - t0) / ms); draw(t); if (t < 1) requestAnimationFrame(f); else res(); })(t0);
    });
  }
  function particleSwap() {
    var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || pbusy) { paintBtn(); return; }
    pbusy = true;
    var curIcon = useEl.getAttribute('href');
    var textOnly = INFO[mode === 'auto' ? resolve(mode) : mode].icon === curIcon;   // same icon: animate only the text
    sample(curIcon, textOnly).then(function (old) {
      ensureCanvas(old.w, old.h); btn.classList.add('pfx'); btn.classList.toggle('pfx-text', textOnly);
      old.parts.forEach(function (p) { var ang = Math.random() * 6.283, sp = 8 + Math.random() * 26; p.vx = Math.cos(ang) * sp; p.vy = Math.sin(ang) * sp - 6; p.d = Math.random() * .35; });
      return run(560, function (t) {
        pctx.clearRect(0, 0, old.w, old.h); pctx.fillStyle = old.color;
        old.parts.forEach(function (p) {
          var k = Math.max(0, (t - p.d) / (1 - p.d)), e = k * k;
          pctx.globalAlpha = p.a * (1 - k); pctx.fillRect(p.x + p.vx * e * 2, p.y + p.vy * e * 2, p.u + k, p.u + k);
        });
        pctx.globalAlpha = 1;
      }).then(function () { paintBtn(); return sample(useEl.getAttribute('href'), textOnly); });
    }).then(function (nw) {
      ensureCanvas(nw.w, nw.h); var D = Math.min(window.devicePixelRatio || 1, 3);
      nw.parts.forEach(function (p) { var ang = Math.random() * 6.283, r = 10 + Math.random() * 30; p.sx = Math.cos(ang) * r; p.sy = Math.sin(ang) * r; p.d = Math.random() * .2; });
      return run(760, function (t) {
        pctx.clearRect(0, 0, nw.w, nw.h); pctx.fillStyle = nw.color;
        nw.parts.forEach(function (p) {
          var k = Math.max(0, Math.min(1, (t - p.d) / .78)), e = 1 - Math.pow(1 - k, 3);   // every particle has landed by 98% of the time: no slow crawling at the end
          var sz = p.u + (1 - e), dd = 1, gx = p.x + p.sx * (1 - e) - (sz - p.u) / 2, gy = p.y + p.sy * (1 - e) - (sz - p.u) / 2;
          if (dd) { gx = Math.round(gx * D) / D; gy = Math.round(gy * D) / D; }   // settled dots sit on whole device pixels (no shimmer)
          pctx.globalAlpha = p.a * Math.min(1, k * 2.5); pctx.fillRect(gx, gy, sz, sz);
        });
        pctx.globalAlpha = 1;
      });
    }).catch(function () { paintBtn(); }).then(function () {
      // hand over to the real icon and text with a short cross-fade (no pop)
      btn.classList.remove('pfx', 'pfx-text'); if (pcv) pcv.style.opacity = '0';
      setTimeout(function () { if (pctx) pctx.clearRect(0, 0, pcv.width, pcv.height); if (pcv) pcv.style.opacity = ''; pbusy = false; }, 320);
    });
  }

  btn.addEventListener('click', function () {
    if (pbusy) return;   // ignore taps until the animation has finished and settled
    var before = useEl && useEl.getAttribute('href');
    mode = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    smooth(paint);
    particleSwap();
    try {
      if (mode === 'auto') localStorage.removeItem('theme');
      else localStorage.setItem('theme', mode);
    } catch (err) { /* private mode: the choice just isn't remembered */ }
  });

  // follow the device while in Auto
  function onSystemChange() { if (mode === 'auto') { smooth(paint); paintBtn(); } }
  if (query) {
    if (query.addEventListener) query.addEventListener('change', onSystemChange);
    else if (query.addListener) query.addListener(onSystemChange);
  }

  // one fixed size in every mode: the label box is as wide as the widest label, so the icon and text
  // always sit on whole pixels and nothing shifts when the animation hands over to the real content
  function lockSize() {
    if (pbusy) return;
    btn.style.minWidth = ''; labelEl.style.minWidth = '';
    var keep = labelEl.textContent, w = 0;
    ORDER.forEach(function (m) { labelEl.textContent = INFO[m].label; w = Math.max(w, labelEl.getBoundingClientRect().width); });
    labelEl.textContent = keep;
    if (w > 0) labelEl.style.minWidth = Math.ceil(w) + 'px';
  }
  paint();
  paintBtn();
  lockSize();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(lockSize);
  window.addEventListener('resize', lockSize);
})();
