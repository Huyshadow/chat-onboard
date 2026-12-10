import { useEffect } from 'react';
import { usePageProbe } from '../../shared/page-probe-context';

/** Test harness only: `ui.open_conv` when the open conversation changes. A no-op unless the page is observed (?observe=1). */
export function useOpenConvObserve(convId: number | null | undefined): void {
  const probe = usePageProbe();
  useEffect(() => (convId === null || convId === undefined || !probe ? undefined : probe.convOpened(convId)), [convId, probe]);
}
