import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const stress = vi.hoisted(() => ({ burnAllCores: vi.fn(), freezeMainThread: vi.fn() }));
vi.mock('../../src/renderer/lib/stress', () => ({ stressTests: stress }));

import { StressButtons } from '../../src/renderer/features/chat/presentation/shell/rail/StressButtons';

afterEach(() => { cleanup(); vi.useRealTimers(); });

const open = () => render(<StressButtons />);

describe('stress test buttons', () => {
  it('CPU off burns every core for 5 s and is disabled until it ends', async () => {
    let finish = () => undefined as void;
    stress.burnAllCores.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    open();
    fireEvent.click(screen.getByTestId('stress-cpu-off'));
    expect(stress.burnAllCores).toHaveBeenCalledWith(5_000);
    expect((screen.getByTestId('stress-cpu-off') as HTMLButtonElement).disabled).toBe(true);
    finish();
    await vi.waitFor(() => expect((screen.getByTestId('stress-cpu-off') as HTMLButtonElement).disabled).toBe(false));
  });

  it('Freeze blocks the main thread once for 10 s, after the click has painted', () => {
    vi.useFakeTimers();
    open();
    fireEvent.click(screen.getByTestId('stress-freeze'));
    expect(stress.freezeMainThread).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(stress.freezeMainThread).toHaveBeenCalledExactlyOnceWith(10_000);
  });
});
