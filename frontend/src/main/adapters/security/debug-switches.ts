// Chromium reads these before any JS runs, so they cannot be removed from inside the app, only refused.
// The EnableNodeCliInspectArguments fuse covers Node's --inspect, not Chromium's DevTools protocol:
// --remote-debugging-port on a packaged build hands any local process the page and window.desktop.
const REFUSED = new Set([
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'inspect',
  'inspect-brk',
  'inspect-port',
  'inspect-publish-uid',
  'js-flags',
  // These undo the sandbox or same-origin policy the hardening relies on, from outside the app.
  'no-sandbox',
  'disable-web-security',
  'disable-site-isolation-trials',
  'allow-running-insecure-content',
  'disable-gpu-sandbox',
  'single-process',
  'no-zygote',
]);

/** The debug switches in argv (argv[0] is the executable), named without their values. */
export function debugSwitchesIn(argv: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  // Chromium accepts one or two dashes (and "/" on Windows), lowercases switches on Windows, and trims
  // each argument before parsing it, so " --remote-debugging-port" is still a switch to Chromium.
  const prefix = platform === 'win32' ? /^(?:--|-|\/)([A-Za-z][A-Za-z-]*)(?:=|$)/ : /^--?([A-Za-z][A-Za-z-]*)(?:=|$)/;
  const found: string[] = [];
  for (const arg of argv.slice(1)) {
    const match = prefix.exec(arg.trim());
    const name = match?.[1]?.toLowerCase();
    if (name && REFUSED.has(name)) found.push(name);
  }
  return found;
}
