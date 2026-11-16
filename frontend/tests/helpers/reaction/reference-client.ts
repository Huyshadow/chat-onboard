// The reference client is the app's frame engine (src/chat/application/frames.ts), run here against the spec
// server with a fake clock: every harness test of it is a test of the code that ships.
import type { createFakeScheduler } from '../fake-scheduler';
import type { SpecServer } from './spec-server';
import { createFrameEngine, type FrameEngineDeps } from '../../../src/chat/application/frames';

export { NO_FLAGS, type FrameFlags as ReferenceFlags } from '../../../src/chat/application/frames';

export type FakeClock = ReturnType<typeof createFakeScheduler>;

export interface ReferenceDeps extends Omit<FrameEngineDeps, 'server' | 'clock'> {
  server: SpecServer;
  clock: FakeClock;
}

export function createReferenceClient(d: ReferenceDeps) {
  return createFrameEngine(d);
}
