import { describe, expect, it } from 'vitest';
import { createRespawningWorker, type WorkerLike } from '../../src/renderer/features/chat/adapters/web/respawning-worker';
import { createFakeScheduler } from '../helpers/fake-scheduler';

function fakeWorker() {
  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const posted: unknown[] = [];
  let terminated = false;
  const w: WorkerLike = {
    postMessage: (m: unknown) => void posted.push(m),
    addEventListener: (type: string, l: EventListenerOrEventListenerObject) => {
      listeners.set(type, [...(listeners.get(type) ?? []), l as (e: unknown) => void]);
    },
    terminate: () => { terminated = true; },
  } as WorkerLike;
  return { w, posted, emit: (type: string, e: unknown = {}) => { for (const l of listeners.get(type) ?? []) l(e); }, terminated: () => terminated };
}

describe('respawning chat Worker (v1/2 Task 9)', () => {
  it('web worker crash → new worker after 1 s', () => {
    const clock = createFakeScheduler();
    const made: ReturnType<typeof fakeWorker>[] = [];
    let respawns = 0;
    const worker = createRespawningWorker(() => { const f = fakeWorker(); made.push(f); return f.w; }, {
      schedule: clock.schedule, now: () => clock.now(), respawned: () => { respawns++; },
    });
    const heard: unknown[] = [];
    worker.addEventListener('message', (e) => heard.push((e as MessageEvent).data));
    worker.postMessage('hello');
    expect(made[0]!.posted).toEqual(['hello']);

    made[0]!.emit('error');
    // The dead Worker is terminated (its navigator.locks lock goes with it); nothing runs for a second.
    expect(made[0]!.terminated()).toBe(true);
    worker.postMessage('dropped');
    clock.advance(999);
    expect(made).toHaveLength(1);
    clock.advance(1);
    expect(made).toHaveLength(2);
    expect(respawns).toBe(1);
    // Listeners carry over; posts go to the new Worker.
    made[1]!.emit('message', { data: 'from the new one' });
    expect(heard).toEqual(['from the new one']);
    worker.postMessage('again');
    expect(made[1]!.posted).toEqual(['again']);

    // The next crashes inside a minute wait 2 s, then 5 s.
    made[1]!.emit('error');
    clock.advance(1_999);
    expect(made).toHaveLength(2);
    clock.advance(1);
    expect(made).toHaveLength(3);
    made[2]!.emit('error');
    clock.advance(4_999);
    expect(made).toHaveLength(3);
    clock.advance(1);
    expect(made).toHaveLength(4);
  });
});
