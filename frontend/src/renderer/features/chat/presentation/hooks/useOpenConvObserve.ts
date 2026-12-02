import { useEffect } from 'react';
import { pageConvOpened } from '@renderer/observe/probe';

/** Test harness only: `ui.open_conv` when the open conversation changes. A no-op unless the page is observed (?observe=1). */
export function useOpenConvObserve(convId: number | null | undefined): void {
  useEffect(() => (convId === null || convId === undefined ? undefined : pageConvOpened(convId)), [convId]);
}
