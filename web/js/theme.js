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
    if (useEl) useEl.setAttribute('href', INFO[mode === 'auto' ? theme : mode].icon);
    if (labelEl) labelEl.textContent = INFO[mode].label;
    var text = 'Theme: ' + INFO[mode].name + '. Switch to ' + INFO[next].name + '.';
    btn.setAttribute('aria-label', text);
    btn.setAttribute('title', text);
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f4f5fc' : '#000000');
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

  btn.addEventListener('click', function () {
    var prev = mode;
    mode = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    if (mode === 'auto') {
      // brief blank beat when going to or from Auto
      btn.classList.add('blank');
      setTimeout(function () { smooth(paint); }, 50);
      setTimeout(function () { btn.classList.remove('blank'); }, 170);
    } else smooth(paint);
    btn.classList.remove('spin'); if (mode !== 'auto') requestAnimationFrame(function () { requestAnimationFrame(function () { btn.classList.add('spin'); }); });
    try {
      if (mode === 'auto') localStorage.removeItem('theme');
      else localStorage.setItem('theme', mode);
    } catch (err) { /* private mode: the choice just isn't remembered */ }
  });

  // follow the device while in Auto
  function onSystemChange() { if (mode === 'auto') smooth(paint); }
  if (query) {
    if (query.addEventListener) query.addEventListener('change', onSystemChange);
    else if (query.addListener) query.addListener(onSystemChange);
  }

  paint();
})();
