/* ==========================================================================
   engine.js – connects the page to the C spell-checking engine.

   The engine is always the same C code. There are two ways to reach it:

   1. "server" mode – you started ./spellcheck, which serves this page and
      answers /api/... requests (local demo).
   2. "wasm" mode   – no server: the C code was compiled to WebAssembly
      (engine.wasm) and runs inside the browser. This is what makes the site
      work on static hosting such as Vercel.

   The page tries the server first and falls back to WebAssembly.
   This file contains no spelling logic: it only moves text in and JSON out.
   ========================================================================== */
const EngineCore = (() => {
  'use strict';

  const MAX_BYTES = 4 * 1024 * 1024;          // same limit as the C server
  const USER_WORDS_KEY = 'spellcheck.userwords.v1';

  let BASE = '';                              // inside the worker: the page's folder, so engine.wasm is found
  let mode = null;                            // 'server' | 'wasm'
  let wasm = null;                            // instance exports
  let wordCount = 0;
  let initPromise = null;
  let savedWords = [];                        // inside the worker: handed over by the page (no localStorage here)

  const fail = (message) => { const e = new Error(message); e.fromServer = true; return e; };

  /* ----------------------------------------------------------- server mode */
  async function serverCall(path, options) {
    const res = await fetch(path, options);
    let data = null;
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    if (!data || typeof data.ok !== 'boolean') throw new Error('not the C server');
    if (!res.ok || data.ok === false) throw fail(data.error || `Server answered ${res.status}`);
    return data;
  }

  /* ------------------------------------------------------------ wasm mode */
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const bytes = () => new Uint8Array(wasm.memory.buffer);   // re-read: memory can grow

  function putString(str) {
    const data = enc.encode(str);
    const ptr = wasm.wasm_alloc(data.length + 1);
    if (!ptr) throw fail('The engine ran out of memory.');
    const mem = bytes();
    mem.set(data, ptr);
    mem[ptr + data.length] = 0;
    return { ptr, len: data.length };
  }

  function takeString(ptr) {                  // read a NUL-terminated C string, then free it
    if (!ptr) throw fail('The engine ran out of memory.');
    const mem = bytes();
    let end = ptr;
    while (mem[end] !== 0) end++;
    const text = dec.decode(mem.subarray(ptr, end));
    wasm.wasm_free(ptr);
    return text;
  }

  async function loadWasm() {
    const [wres, dres] = await Promise.all([fetch(BASE + 'engine.wasm'), fetch(BASE + 'dictionary.txt')]);
    if (!wres.ok || !dres.ok) throw new Error('engine.wasm or dictionary.txt not found');

    const module = await WebAssembly.compile(await wres.arrayBuffer());
    const dictBytes = new Uint8Array(await dres.arrayBuffer());

    // The C library inside the .wasm asks the host for a few system services
    // (WASI). The engine never needs files or a console, so these are stubs.
    let memory = null;
    const view = () => new DataView(memory.buffer);
    const impl = {
      clock_time_get: (_id, _prec, out) => { view().setBigUint64(out, BigInt(Math.round(performance.now() * 1e6)), true); return 0; },
      fd_write: (_fd, iovs, n, written) => {
        const v = view(); let total = 0;
        for (let i = 0; i < n; i++) total += v.getUint32(iovs + i * 8 + 4, true);
        v.setUint32(written, total, true); return 0;
      },
      fd_fdstat_get: () => 8, fd_fdstat_set_flags: () => 8, fd_prestat_get: () => 8,
      fd_prestat_dir_name: () => 8, fd_close: () => 0, fd_read: () => 8, fd_seek: () => 70,
      path_open: () => 44,
      proc_exit: (code) => { throw new Error('engine exited with code ' + code); },
    };
    const wasi = {};
    for (const imp of WebAssembly.Module.imports(module)) wasi[imp.name] = impl[imp.name] || (() => 52);

    const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi });
    wasm = instance.exports;
    memory = wasm.memory;
    if (wasm._initialize) wasm._initialize();

    // hand the dictionary file to the C code
    const ptr = wasm.wasm_alloc(dictBytes.length + 1);
    bytes().set(dictBytes, ptr);
    bytes()[ptr + dictBytes.length] = 0;
    wordCount = wasm.engine_load_dictionary(ptr, dictBytes.length);
    wasm.wasm_free(ptr);
    if (wordCount <= 0) throw new Error('dictionary could not be loaded');

    // words the user added earlier ("Add to dictionary") live in this browser
    try {
      const saved = typeof localStorage === 'undefined' ? savedWords : JSON.parse(localStorage.getItem(USER_WORDS_KEY) || '[]');
      for (const w of saved) addWordWasm(w);
    } catch (_) { /* storage unavailable */ }
    wordCount = wasm.engine_word_count();
  }

  function addWordWasm(word) {
    const s = putString(word);
    const rc = wasm.engine_add_word(s.ptr);
    wasm.wasm_free(s.ptr);
    return rc;
  }

  /* ------------------------------------------------------------ public API */
  function init() {
    if (mode) return Promise.resolve({ mode, words: wordCount });
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        // only a local ./spellcheck server has /api; on a hosted site go straight to WebAssembly (no 404)
        const local = /^(localhost|127\.|\[::1\]|192\.168\.|10\.)/.test(location.hostname) || location.protocol === 'file:';
        if (!local) throw new Error('hosted');
        const info = await serverCall('/api/info');
        mode = 'server'; wordCount = info.words;
      } catch (_) {
        await loadWasm();
        mode = 'wasm';
      }
      return { mode, words: wordCount };
    })();
    initPromise.catch(() => { initPromise = null; });   // allow another try later
    return initPromise;
  }

  async function check(text) {
    await init();
    if (!text) throw fail('Please enter some text to check.');
    if (mode === 'server') {
      return serverCall('/api/check', { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: text });
    }
    if (enc.encode(text).length > MAX_BYTES) throw fail('That text is too large (limit 4 MB).');
    const s = putString(text);
    const out = wasm.engine_check(s.ptr, s.len);
    wasm.wasm_free(s.ptr);
    return JSON.parse(takeString(out));
  }

  async function addWord(word, persist) {
    await init();
    if (mode === 'server') {
      return serverCall('/api/add?persist=' + (persist ? 1 : 0), { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: word });
    }
    const rc = addWordWasm(word);
    if (rc < 0) throw fail('That is not a valid word.');
    if (persist && typeof localStorage !== 'undefined') {
      try {
        const saved = JSON.parse(localStorage.getItem(USER_WORDS_KEY) || '[]');
        saved.push(word.toLowerCase());
        localStorage.setItem(USER_WORDS_KEY, JSON.stringify(saved));
      } catch (_) { /* ignore */ }
    }
    return { ok: true, added: rc === 1 };
  }

  async function distance(a, b) {
    await init();
    if (mode === 'server') return serverCall(`/api/distance?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`);
    if (!a || !b || a.length > 20 || b.length > 20) throw fail('Words must be 1 to 20 letters long.');
    if (!/^[A-Za-z]+$/.test(a) || !/^[A-Za-z]+$/.test(b)) throw fail('Use letters only.');
    const sa = putString(a.toLowerCase()), sb = putString(b.toLowerCase());
    const out = wasm.engine_distance(sa.ptr, sb.ptr);
    wasm.wasm_free(sa.ptr); wasm.wasm_free(sb.ptr);
    return JSON.parse(takeString(out));
  }

  return { init, check, addWord, distance, setBase(b) { BASE = b; }, setSaved(w) { savedWords = w; }, get mode() { return mode; } };
})();

/* ----------------------------------------------------------------------------
   Where the engine runs.
   - In a browser the C engine lives in a Web Worker, so loading the dictionary and checking
     big texts never freezes the page (this matters on older phones).
   - Without Worker support (or in Node, for the tests) it runs directly in this thread.
   ---------------------------------------------------------------------------- */
const Engine = (() => {
  'use strict';
  const inWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;

  if (inWorker) {                                   // ---- worker side: answer the page's calls
    self.onmessage = async (e) => {
      const { id, op, args } = e.data;
      try {
        if (op === 'init') { EngineCore.setBase(args[0]); EngineCore.setSaved(args[1]); }
        const value = op === 'init' ? await EngineCore.init() : await EngineCore[op](...args);
        self.postMessage({ id, ok: true, value, mode: EngineCore.mode });
      } catch (err) {
        self.postMessage({ id, ok: false, message: err.message, fromServer: !!err.fromServer });
      }
    };
    return null;
  }

  const SCRIPT = typeof document !== 'undefined' && document.currentScript ? document.currentScript.src : null;
  if (typeof Worker === 'undefined' || !SCRIPT) return EngineCore;   // no worker: run in this thread

  let worker = null, nextId = 1, mode = null, initPromise = null;
  const pending = new Map();
  function start() {
    worker = new Worker(SCRIPT);
    worker.onmessage = (e) => {
      const m = e.data, p = pending.get(m.id); if (!p) return;
      pending.delete(m.id);
      if (m.mode) mode = m.mode;
      if (m.ok) p.resolve(m.value); else { const err = new Error(m.message); err.fromServer = m.fromServer; p.reject(err); }
    };
    worker.onerror = () => { const fail = [...pending.values()]; pending.clear(); fail.forEach((p) => p.reject(new Error('The engine could not start.'))); };
  }
  function call(op, ...args) {
    if (!worker) start();
    return new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); worker.postMessage({ id, op, args }); });
  }
  const KEY = 'spellcheck.userwords.v1';
  const saved = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (_) { return []; } };

  return {
    init() {
      if (!initPromise) { initPromise = call('init', location.href.replace(/[#?].*$/, '').replace(/[^/]*$/, ''), saved()); initPromise.catch(() => { initPromise = null; }); }
      return initPromise;
    },
    check: (text) => call('check', text),
    async addWord(word, persist) {
      const r = await call('addWord', word, false);
      if (persist) { try { const list = saved(); list.push(word.toLowerCase()); localStorage.setItem(KEY, JSON.stringify(list)); } catch (_) { /* ignore */ } }
      return r;
    },
    distance: (a, b) => call('distance', a, b),
    get mode() { return mode; },
  };
})();
