(() => {
  try {
    const theme = globalThis.localStorage.getItem('deskflow.theme');
    if (theme === 'light' || theme === 'dark') globalThis.document.documentElement.dataset.theme = theme;
  } catch {
    // Use the system theme when storage is unavailable.
  }
})();
