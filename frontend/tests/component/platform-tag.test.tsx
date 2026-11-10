import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PlatformTag } from '../../src/renderer/features/chat/presentation/components/PlatformTag';

afterEach(cleanup);

describe('PlatformTag', () => {
  it('says Desktop with a title for the device', () => {
    const { container } = render(<PlatformTag platform="desktop" device="device-1" />);
    const tag = container.querySelector('.platform-tag')!;
    expect(tag.textContent).toBe('Desktop');
    expect(tag.getAttribute('title')).toBe('device-1');
  });

  it('says Browser', () => {
    const { container } = render(<PlatformTag platform="browser" />);
    expect(container.querySelector('.platform-tag')!.textContent).toBe('Browser');
  });

  it('the icon is hidden from assistive tech', () => {
    const { container } = render(<PlatformTag platform="desktop" />);
    expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('has no title without a device', () => {
    const { container } = render(<PlatformTag platform="browser" device={null} />);
    expect(container.querySelector('.platform-tag')!.hasAttribute('title')).toBe(false);
  });

  it('carries data-platform', () => {
    const { container } = render(<PlatformTag platform="browser" />);
    expect(container.querySelector('.platform-tag')!.getAttribute('data-platform')).toBe('browser');
  });
});
