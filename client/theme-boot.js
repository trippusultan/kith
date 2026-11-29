// Paints the chosen theme before the first frame, so the boot figure is already on the right paper. The same rule as
// resolveTheme in features/themes.js, which takes over once the app runs: a stored theme wins, "auto" or nothing
// follows the device. A classic script in <head>, so it runs before the body is drawn.
(function () {
  var theme = null;
  try { theme = (JSON.parse(localStorage.getItem('parley.appearance') || 'null') || {}).theme; } catch (e) { theme = null; }
  if (theme !== 'lamplight' && theme !== 'dusk' && theme !== 'light') {
    theme = window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'lamplight';
  }
  document.documentElement.setAttribute('data-theme', theme);
})();
