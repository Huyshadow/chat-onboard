import { describe, expect, it } from 'vitest';
import { createPointerMotion } from '../../src/renderer/features/chat/presentation/components/thread/pointer-motion';

/** A document that only records its pointermove listener, and a clock the test moves. */
function setup() {
  let listener: ((e: { clientX: number; clientY: number }) => void) | null = null;
  const doc = { addEventListener: (_t: string, fn: (e: { clientX: number; clientY: number }) => void) => { listener = fn; } };
  let t = 0;
  const motion = createPointerMotion(doc, () => t);
  motion.install();
  return { motion, move: (x: number, y: number) => listener!({ clientX: x, clientY: y }), at: (ms: number) => { t = ms; } };
}

describe('pointer motion', () => {
  it('a pointer that moved onto the bubble: its position is not the last one recorded', () => {
    const { motion, move, at } = setup();
    move(10, 10);
    at(5_000);
    expect(motion.movedOnto({ clientX: 40, clientY: 80 })).toBe(true);
  });

  it('a still pointer that a scrolling bubble slid under: same position, last moved long ago', () => {
    const { motion, move, at } = setup();
    move(40, 80);
    at(5_000);
    expect(motion.movedOnto({ clientX: 40, clientY: 80 })).toBe(false);
  });

  it('a pointer still moving when the bubble arrives under it counts as moving', () => {
    const { motion, move, at } = setup();
    at(1_000);
    move(40, 80);
    at(1_100);
    expect(motion.movedOnto({ clientX: 40, clientY: 80 })).toBe(true);
  });

  it('before any move is seen (the first hover after load) the bar opens as before', () => {
    const { motion } = setup();
    expect(motion.movedOnto({ clientX: 1, clientY: 1 })).toBe(true);
  });

  it('a synthetic move at the same position does not refresh the time', () => {
    const { motion, move, at } = setup();
    move(40, 80);
    at(5_000);
    move(40, 80);
    expect(motion.movedOnto({ clientX: 40, clientY: 80 })).toBe(false);
  });
});
