/* ==========================================================================
   SpellCheck – browser side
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
    result: null,        // last JSON from the C engine
    resultText: '',      // the exact text that result belongs to
    errors: [],          // [{start, end, word, sug[]}] positions inside resultText
    corrections: 0,      // replacements made by the user
    live: false,         // re-check automatically while typing (after the first check)
    seq: 0,              // request counter, used to drop out-of-date answers
    online: false,
    popIndex: -1,
    hasOriginal: false,  // the "Original text" card keeps what was first checked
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

  /* Replace text[start,end) – uses execCommand so Ctrl+Z still works. */
  function replaceRange(start, end, replacement) {
    el.editor.focus({ preventScroll: true });
    el.editor.setSelectionRange(start, end);
    let ok = false;
    try { ok = document.execCommand('insertText', false, replacement); } catch (_) { ok = false; }
    if (!ok) {
      el.editor.setRangeText(replacement, start, end, 'end');
      el.editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function setEditorText(text) {
    replaceRange(0, el.editor.value.length, text);
  }

  /* ---------------------------------------------------------- run a check */
  function setBusy(busy) {
    el.checkBtn.disabled = busy;
    el.checkBtn.firstElementChild.outerHTML = busy ? '<span class="spin"></span>' : icon('check');
    el.checkLabel.textContent = busy ? 'Checking…' : 'Check Spelling';
  }

  let debounce = null;
  function scheduleLiveCheck() {
    clearTimeout(debounce);
    debounce = setTimeout(() => runCheck(false), 420);
  }

  async function runCheck(manual) {
    clearTimeout(debounce);
    const text = el.editor.value;

    if (!text.trim()) {
      if (manual) { toast('Type or paste some text first.', 'warn'); el.editor.focus(); }
      resetResults();
      return false;
    }

    const seq = ++state.seq;
    setBusy(true);
    try {
      const data = await Engine.check(text);
      if (seq !== state.seq) return false;           // a newer check has started
      if (el.editor.value !== text) return false;    // the user kept typing

      applyResult(text, data, manual);
      state.live = true;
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

    state.result = data;
    state.resultText = text;
    state.errors = rebuilt === text ? errors : [];   // safety net: never highlight the wrong place
    closePopover();
    renderBackdrop();
    renderIssues();
    renderDashboard(data, manual);
    el.issues.classList.remove('stale');
    showHint(`Checked ${nf.format(data.stats.words)} words in ${data.stats.ms.toFixed(1)} ms by the C engine` +
      (data.stats.skipped ? ` · suggestions skipped for ${nf.format(data.stats.skipped)} words (very large text)` : ''), false);
  }

  function resetResults() {
    state.seq++;
    state.result = null; state.resultText = ''; state.errors = []; state.live = false;
    closePopover();
    renderBackdrop();
    renderIssues();
    el.dash.hidden = true;
    state.hasOriginal = false;
    ['wrongCount', 'rightCount', 'totalCount'].forEach((id) => { $('#' + id).textContent = '0'; });
    $('#fixedDoc').innerHTML = '';
    el.issues.classList.remove('stale');
    showHint('Tip: press Ctrl + Enter to check', false);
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
    state.errors.forEach((e, i) => {
      const card = document.createElement('div');
      card.className = 'issue';
      card.dataset.i = i;
      card.style.setProperty('--i', Math.min(i, 12));
      const chips = e.sug.length
        ? e.sug.map((s) => `<button class="chip" data-act="pick" data-s="${esc(s)}">${esc(s)}</button>`).join('')
        : '';
      card.innerHTML =
        `<button class="issue-word" data-act="goto" title="Show in text">${esc(e.word)}</button>` +
        (e.sug.length ? `<div class="chips">${chips}</div>` : `<div class="no-sug">No suggestions found</div>`) +
        `<div class="issue-actions"><button class="linkbtn" data-act="ignore">Ignore</button>` +
        `<button class="linkbtn" data-act="add">Add to dictionary</button></div>`;
      frag.appendChild(card);
    });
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
    animateNumber($('#stFixed'), state.corrections);
    $('#stBar').style.width = s.accuracy + '%';
    $('#engineNote').textContent =
      `Checked ${nf.format(s.words)} words in ${s.ms.toFixed(1)} ms. Every verdict and suggestion was produced by the C engine.`;

    $('#wrongCount').textContent = nf.format(s.errors);
    $('#rightCount').textContent = nf.format(s.correct);
    $('#totalCount').textContent = nf.format(s.words);

    let fixed = '';
    for (const seg of data.segments) {
      fixed += esc(seg.pre) + (seg.sug.length
        ? `<span class="fixed" title="was: ${esc(seg.word)}">${esc(seg.sug[0])}</span>`
        : `<span class="unfixed" title="no suggestion found">${esc(seg.word)}</span>`);
    }
    $('#fixedDoc').innerHTML = fixed + esc(data.tail);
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
    if (!e || state.resultText !== el.editor.value) return;
    closePopover();
    replaceRange(e.start, e.end, word);
    state.corrections++;
    animateNumber($('#stFixed'), state.corrections);
    el.editor.setSelectionRange(e.start + word.length, e.start + word.length);
  }

  async function teachEngine(i, persist) {
    const e = state.errors[i];
    if (!e) return;
    closePopover();
    try {
      await Engine.addWord(e.word, persist);
      toast(persist ? `“${e.word}” added to your dictionary` : `Ignoring “${e.word}”`);
      runCheck(false);
    } catch (err) {
      toast(err.fromServer ? err.message : 'The C engine is not available.', 'err');
    }
  }

  async function fixAll() {
    if (state.resultText !== el.editor.value) await runCheck(false);
    const fixable = state.errors.filter((e) => e.sug.length).length;
    if (!state.result || !fixable) { toast('Nothing to fix.', 'warn'); return; }
    const corrected = state.result.corrected;
    setEditorText(corrected);
    state.corrections += fixable;
    toast(`${fixable} ${fixable === 1 ? 'word' : 'words'} corrected.`);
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
    state.errors = [];
    renderBackdrop();
    if (!el.editor.value.trim()) { resetResults(); return; }
    if (state.live) {
      el.issues.classList.add('stale');
      scheduleLiveCheck();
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
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runCheck(true); }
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

  el.checkBtn.addEventListener('click', () => runCheck(true));
  el.fixAll.addEventListener('click', fixAll);

  el.clearBtn.addEventListener('click', () => {
    el.editor.focus();
    el.editor.select();
    let ok = false;
    try { ok = document.execCommand('delete'); } catch (_) { ok = false; }
    if (!ok) { el.editor.value = ''; el.editor.dispatchEvent(new Event('input', { bubbles: true })); }
    state.corrections = 0;
    resetResults();
    updateCounts(); autosize();
  });


  $('#copyBtn').addEventListener('click', async () => {
    if (!state.result) return;
    toast(await copyText(state.result.corrected) ? 'Corrected text copied.' : 'Copy failed – select the text and press Ctrl+C.', 'ok');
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

  // glow that follows the mouse on feature cards
  $$('.fcard').forEach((card) => {
    card.addEventListener('pointermove', (e) => {
      const r = card.getBoundingClientRect();
      card.style.setProperty('--mx', (e.clientX - r.left) + 'px');
      card.style.setProperty('--my', (e.clientY - r.top) + 'px');
    });
  });

  // "How it works": light the six steps one after another
  const steps = $$('#steps .step');
  let stepNo = 0, stepsVisible = false;
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((en) => { stepsVisible = en[0].isIntersecting; }, { threshold: .2 }).observe($('#steps'));
  }
  setInterval(() => {
    if (!stepsVisible) return;
    steps.forEach((s, i) => s.classList.toggle('on', i === stepNo));
    stepNo = (stepNo + 1) % steps.length;
  }, 1500);

  /* ---------------------------------------------------------------- boot */
  renderIssues();
  updateCounts();
  autosize();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(autosize);
  pingEngine().then(() => { if (state.online) runLevenshtein('kitten', 'sitting'); });
})();
