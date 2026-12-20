import type { PagePowerDeps } from './page-power';

// The browser's own power signals for the page's power ladder, where the browser has them: the Compute Pressure API (Chrome 125+),
// long animation frames (Chrome 123+) and, on the web build only, the Battery Status API (desktop gets the battery from the main process instead).
export function browserPower(opts: { battery?: boolean } = {}): Pick<PagePowerDeps, 'PressureObserver' | 'PerformanceObserver' | 'getBattery'> {
  const g = globalThis as {
    PressureObserver?: PagePowerDeps['PressureObserver'];
    PerformanceObserver?: PagePowerDeps['PerformanceObserver'] & { supportedEntryTypes?: readonly string[] };
    navigator?: { getBattery?: PagePowerDeps['getBattery'] };
  };
  const nav = g.navigator;
  const frames = g.PerformanceObserver?.supportedEntryTypes?.includes('long-animation-frame') ? g.PerformanceObserver : undefined;
  return {
    ...(g.PressureObserver && { PressureObserver: g.PressureObserver }),
    ...(frames && { PerformanceObserver: frames }),
    ...(opts.battery && nav?.getBattery && { getBattery: () => nav.getBattery!.call(nav) }),
  };
}
