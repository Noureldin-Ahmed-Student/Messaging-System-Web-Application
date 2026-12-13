/*
 * Light / dark look, shared by the chat page and metrics.html. It is loaded in <head>, so
 * the saved choice is already on <html> before the first paint (no flash of the other look).
 * Dark is the default; the choice is remembered by the browser.
 *
 * The switch itself is animated: the new look spreads out of the clicked button in a circle
 * (a view transition) while the button's icon turns from sun to moon. Browsers without view
 * transitions melt the colours instead (.theme-fade in style.css).
 */
(function () {
  'use strict';
  const root = document.documentElement;
  const KEY = 'msg.theme';
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let switching = false;                              // a circle reveal is playing

  function savedTheme() {
    try { return JSON.parse(localStorage.getItem(KEY)) === 'light' ? 'light' : 'dark'; } catch (e) { return 'dark'; }
  }

  function paint(theme) {
    root.dataset.theme = theme;
    try { localStorage.setItem(KEY, JSON.stringify(theme)); } catch (e) { /* storage full/blocked */ }
    const label = theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode';
    document.querySelectorAll('.theme-toggle').forEach((b) => { b.setAttribute('aria-label', label); b.title = label; });
    const bar = document.querySelector('meta[name="theme-color"]');   // phone browser bars follow the look
    if (bar) bar.content = theme === 'light' ? '#edf1f9' : '#05070d';
  }

  function switchTheme(button) {
    const next = root.dataset.theme === 'light' ? 'dark' : 'light';
    if (reduceMotion) { paint(next); return; }
    if (!document.startViewTransition) {              // no circle reveal here: melt the colours instead
      root.classList.add('theme-fade');
      paint(next);
      button.classList.remove('swap'); void button.offsetWidth; button.classList.add('swap');
      setTimeout(() => root.classList.remove('theme-fade'), 600);
      return;
    }
    switching = true;
    root.classList.add('theme-snap');                 // the new "photo" must show the finished colours
    const r = button.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const reach = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));   // out to the far corner
    const vt = document.startViewTransition(() => paint(next));
    vt.ready.then(() => root.animate(
      { clipPath: ['circle(0px at ' + x + 'px ' + y + 'px)', 'circle(' + reach + 'px at ' + x + 'px ' + y + 'px)'] },
      { duration: 650, easing: 'cubic-bezier(.4, 0, .2, 1)', pseudoElement: '::view-transition-new(root)' },
    )).catch(() => {});
    vt.finished.catch(() => {}).finally(() => { root.classList.remove('theme-snap'); switching = false; });
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('.theme-toggle') : null;
    if (b && !switching) switchTheme(b);
  });

  root.dataset.theme = savedTheme();                  // before first paint
  document.addEventListener('DOMContentLoaded', () => paint(root.dataset.theme));   // labels, once the buttons exist
})();
