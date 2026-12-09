import { createContext, useContext } from 'react';
import type { PageProbe } from '../../ports/page-probe';

/** The page's observation probe, provided by the page entry (main.tsx, web/main.tsx). Without a provider observing is off: every hook that reads it does nothing. */
export const PageProbeContext = createContext<PageProbe | null>(null);

export const usePageProbe = (): PageProbe | null => useContext(PageProbeContext);
