import { useState } from 'react';
import { stressTests, type StressTests } from '@renderer/lib/stress';

/** How long each stress test holds the CPU. */
const CPU_OFF_MS = 5_000;
const FREEZE_MS = 10_000;

/** The rail's two manual stress tests, to watch the reactions under load by hand: "CPU off" (every core busy, so only
 * the GPU compositor keeps up) and a one-shot main-thread freeze. Only a REACTION_BENCH=1 build has them (lib/stress.ts). */
export function StressButtons() {
  return stressTests && <StressRailButtons stress={stressTests} />;
}

function StressRailButtons({ stress }: { stress: StressTests }) {
  const [burning, setBurning] = useState(false);

  const cpuOff = () => {
    setBurning(true);
    void stress.burnAllCores(CPU_OFF_MS).finally(() => setBurning(false));
  };
  // Let the click paint first, then block: the freeze is then visible on screen, not hidden inside the click.
  const freeze = () => setTimeout(() => stress.freezeMainThread(FREEZE_MS), 50);

  const cpuLabel = burning
    ? 'CPU off: every core is busy…'
    : `CPU off: keep every CPU core busy for ${CPU_OFF_MS / 1000} s (only GPU-drawn animation keeps moving)`;
  const freezeLabel = `Freeze: block the main thread for ${FREEZE_MS / 1000} s (one long task, the UI stops responding)`;
  return (
    <>
      <button type="button" className="chat-rail-btn" data-testid="stress-cpu-off" aria-label={cpuLabel} title={cpuLabel} disabled={burning} onClick={cpuOff}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <path d="M9 2.5v3.5M15 2.5v3.5M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5M9.5 9.5l5 5M14.5 9.5l-5 5" />
        </svg>
      </button>
      <button type="button" className="chat-rail-btn" data-testid="stress-freeze" aria-label={freezeLabel} title={freezeLabel} onClick={freeze}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 2.5v19M4 7l16 10M20 7 4 17M9.5 4 12 6l2.5-2M9.5 20l2.5-2 2.5 2" />
        </svg>
      </button>
    </>
  );
}
