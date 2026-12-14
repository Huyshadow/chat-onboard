import type { PagePowerDeps } from './page-power';

// The browser's own power signals for the page's power ladder, where the browser has them: the Compute Pressure API (Chrome 125+)
// and, on the web build only, the Battery Status API (desktop gets the battery from the main process instead).
export function browserPower(opts: { battery?: boolean } = {}): Pick<PagePowerDeps, 'PressureObserver' | 'getBattery'> {
  const g = globalThis as { PressureObserver?: PagePowerDeps['PressureObserver']; navigator?: { getBattery?: PagePowerDeps['getBattery'] } };
  const nav = g.navigator;
  return {
    ...(g.PressureObserver && { PressureObserver: g.PressureObserver }),
    ...(opts.battery && nav?.getBattery && { getBattery: () => nav.getBattery!.call(nav) }),
  };
}
