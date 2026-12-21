/* Light / dark theme toggle. The saved choice is applied before first paint
   by a tiny inline script in <head>; this file only wires up the button. */
(function () {
  'use strict';
  var root = document.documentElement;
  var btn = document.getElementById('themeToggle');
  var label = document.getElementById('themeLabel');
  var meta = document.querySelector('meta[name="theme-color"]');
  if (!btn) return;
  var icon = btn.querySelector('use');

  function paint(theme) {
    var light = theme === 'light';
    root.dataset.theme = theme;
    // the button offers the *other* theme
    label.textContent = light ? 'Dark mode' : 'Light mode';
    icon.setAttribute('href', light ? '#i-moon' : '#i-sun');
    btn.setAttribute('aria-pressed', String(light));
    btn.setAttribute('aria-label', light ? 'Switch to dark mode' : 'Switch to light mode');
    if (meta) meta.setAttribute('content', light ? '#f4f5fc' : '#07080d');
  }

  paint(root.dataset.theme === 'light' ? 'light' : 'dark');

  btn.addEventListener('click', function () {
    var next = root.dataset.theme === 'light' ? 'dark' : 'light';
    paint(next);
    try { localStorage.setItem('theme', next); } catch (e) { /* private mode: just don't remember */ }
  });
})();
