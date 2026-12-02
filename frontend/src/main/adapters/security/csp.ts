import type { Session } from 'electron';
import { WORKER_POLICY_NAME } from '@shared/trusted-types';
import { originOf } from './origins';

/** `observeOrigin`: test harness only (CHAT_OBSERVE=1): the collector the page's sink posts to. Unset, the policy is the shipped one. */
export function buildCsp(opts: { devServerUrl?: string | undefined; observeOrigin?: string | undefined }): string {
  const dev = opts.devServerUrl ? originOf(opts.devServerUrl) : null;
  // 'wasm-unsafe-eval' lets the reaction animation worker compile the bundled ThorVG wasm (same origin, via
  // connect-src 'self'); it does not allow eval() or new Function().
  const script = ["'self'", "'wasm-unsafe-eval'"];
  const style = ["'self'"];
  const connect = ["'self'"];
  if (dev) {
    // Vite's React-refresh preamble is an inline script and dev CSS is injected as <style>; prod has neither.
    script.push("'unsafe-inline'");
    style.push("'unsafe-inline'");
    connect.push(dev.replace(/^http/, 'ws'));
  }
  if (opts.observeOrigin) connect.push(opts.observeOrigin);
  // Every fetch directive is named, even when it equals default-src: a later loosening of default-src
  // must not silently open frames, media or manifests the app has never used.
  const directives: [string, string[]][] = [
    ['default-src', ["'self'"]],
    ['script-src', script],
    ['style-src', style],
    // media: is our own scheme (media://m/<id>), served from main's cache; no remote image or video origin.
    // blob: is a file the user picked (the custom react preview, an SVG drawn into its still), as on the web.
    ['img-src', ["'self'", 'media:', 'blob:']],
    ['font-src', ["'self'"]],
    ['connect-src', connect],
    ['worker-src', ["'self'"]],
    ['frame-src', ["'none'"]],
    ['media-src', ['media:']],
    ['manifest-src', ["'none'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'none'"]],
    ['frame-ancestors', ["'none'"]],
  ];
  if (!dev) {
    // Every DOM sink that turns a string into code (innerHTML, script.src, new Worker(url)) now demands a
    // typed value from a named policy. Dev skips it: Vite's HMR overlay writes innerHTML.
    directives.push(['require-trusted-types-for', ["'script'"]], ['trusted-types', [WORKER_POLICY_NAME]]);
  }
  return directives.map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
}

export function applyCspHeader(ses: Session, csp: string, urlPatterns: string[]): void {
  ses.webRequest.onHeadersReceived({ urls: urlPatterns }, (details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
  });
}
