// Applies T3 Code's resolved theme payload (from main process IPC) onto :root CSS variables.
(() => {
  const APPLIED_KEYS = new Set();

  function applyT3Theme(theme) {
    if (!theme || typeof theme !== 'object') return;
    const root = document.documentElement;
    if (theme.appearance === 'dark' || theme.appearance === 'light') {
      root.dataset.appearance = theme.appearance;
      root.style.colorScheme = theme.appearance;
    }
    if (typeof theme.id === 'string' && theme.id) {
      root.dataset.t3Theme = theme.id;
    }
    const vars = theme.vars && typeof theme.vars === 'object' ? theme.vars : {};
    for (const prev of APPLIED_KEYS) {
      if (!(prev in vars)) {
        root.style.removeProperty(prev);
        APPLIED_KEYS.delete(prev);
      }
    }
    for (const [k, v] of Object.entries(vars)) {
      if (k.startsWith('--') && typeof v === 'string' && v) {
        root.style.setProperty(k, v);
        APPLIED_KEYS.add(k);
      }
    }
  }

  window.applyT3Theme = applyT3Theme;
  if (window.pet && typeof window.pet.onTheme === 'function') {
    window.pet.onTheme(applyT3Theme);
  }
  if (window.pet && typeof window.pet.theme === 'function') {
    window.pet.theme().then(applyT3Theme).catch(() => {});
  }
})();
