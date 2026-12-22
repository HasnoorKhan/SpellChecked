/* Theme control: Auto (default), Light or Dark.
   - Auto follows the device setting and changes live when the device switches.
   - The saved choice is applied before first paint by the inline script in <head>;
     this file only wires up the buttons and keeps Auto in sync with the system. */
(function () {
  'use strict';
  var root = document.documentElement;
  var group = document.getElementById('themeSwitch');
  var meta = document.querySelector('meta[name="theme-color"]');
  if (!group) return;

  var buttons = Array.prototype.slice.call(group.querySelectorAll('button[data-mode]'));
  var query = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  var mode = root.dataset.themeMode || 'auto';

  function resolve(m) {
    if (m === 'light' || m === 'dark') return m;
    return query && query.matches ? 'light' : 'dark';
  }

  function paint() {
    var theme = resolve(mode);
    root.dataset.theme = theme;
    root.dataset.themeMode = mode;
    // only the active choice is highlighted: in Auto, just "Auto" is lit
    buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); });
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f4f5fc' : '#07080d');
  }

  group.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('button[data-mode]') : null;
    if (!b) return;
    mode = b.dataset.mode;
    paint();
    try {
      if (mode === 'auto') localStorage.removeItem('theme');
      else localStorage.setItem('theme', mode);
    } catch (err) { /* private mode: the choice just isn't remembered */ }
  });

  // follow the device while in Auto
  function onSystemChange() { if (mode === 'auto') paint(); }
  if (query) {
    if (query.addEventListener) query.addEventListener('change', onSystemChange);
    else if (query.addListener) query.addListener(onSystemChange);
  }

  paint();
})();
