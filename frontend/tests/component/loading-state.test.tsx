import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LoadingState } from '../../src/renderer/features/chat/presentation/shell/screens/LoadingState';

afterEach(cleanup);

describe('LoadingState', () => {
  it('announces what is loading as a polite status', () => {
    render(<LoadingState label="Loading conversations…" />);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toBe('Loading conversations…');
    expect(document.querySelector('.chat-skeleton')).toBeNull();
  });

  it('draws placeholder rows that stay out of the accessibility tree', () => {
    render(<LoadingState label="Opening chat…" rows={3} />);
    const skeleton = document.querySelector('.chat-skeleton')!;
    expect(skeleton.getAttribute('aria-hidden')).toBe('true');
    expect(skeleton.querySelectorAll('.chat-skeleton-row')).toHaveLength(3);
    expect(screen.getByRole('status').textContent).toBe('Opening chat…');
  });
});
