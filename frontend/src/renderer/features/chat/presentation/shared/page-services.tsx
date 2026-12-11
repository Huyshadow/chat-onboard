import type { ReactNode } from 'react';
import type { PageProbe } from '../../ports/page-probe';
import { PageProbeContext } from './page-probe-context';
import { createReceiveRules, ReceiveRulesContext, type ReceiveRules } from '../reactions/receive-rules';
import { WidePanelOpenContext, type WidePanelOpen } from '../reactions/components/FramePicker';
import { ReactPartSourceContext, type ReactPartSource } from '../reactions/part-source';
import { createIdlePartSource } from '../reactions/part-source';

/** What the UI shares across one page and the page entry (main.tsx, web/main.tsx) makes once: no module-level state in the UI. */
export interface PageServices {
  /** Observation (the harness); undefined while observing is off. */
  probe: PageProbe | undefined;
  /** Scroll gates and start pacers of received reaction plays. */
  receiveRules: ReceiveRules;
  /** Whether a full reaction panel is open (the pickers read and set it). */
  widePanelOpen: WidePanelOpen;
  /** Where the downloaded react parts are read from (desktop: the media protocol + IPC; web: the page's parts database). */
  parts: ReactPartSource;
}

export function createPageServices(probe?: PageProbe, parts: ReactPartSource = createIdlePartSource()): PageServices {
  return { probe, receiveRules: createReceiveRules(), widePanelOpen: { current: false }, parts };
}

export function PageServicesProvider({ services, children }: { services: PageServices; children: ReactNode }) {
  return (
    <PageProbeContext.Provider value={services.probe ?? null}>
      <ReceiveRulesContext.Provider value={services.receiveRules}>
        <WidePanelOpenContext.Provider value={services.widePanelOpen}>
          <ReactPartSourceContext.Provider value={services.parts}>{children}</ReactPartSourceContext.Provider>
        </WidePanelOpenContext.Provider>
      </ReceiveRulesContext.Provider>
    </PageProbeContext.Provider>
  );
}
