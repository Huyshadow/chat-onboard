import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from '../../src/renderer/app/App';

vi.mock('../../src/renderer/features/chat/components/ChatPanel', () => ({ ChatPanel: () => <section aria-label="Chat">Chat interface</section> }));
vi.mock('../../src/renderer/lib/perf', () => ({ readyReporter: { firstRender: vi.fn(), interactive: () => Promise.resolve() } }));
afterEach(cleanup);

test('opens directly into chat without the application sidebar', () => {
  const { container } = render(<App />);
  expect(screen.getByRole('region', { name: 'Chat' })).toBeTruthy();
  expect(container.querySelector('aside')).toBeNull();
  expect(screen.queryByRole('navigation', { name: 'Sections' })).toBeNull();
});
