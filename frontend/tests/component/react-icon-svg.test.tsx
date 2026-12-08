// A builtin react is drawn from the best still this build has: idle.svg (the SVG set), else idle.webp (the Lottie set), else its glyph.
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReactIcon } from '../../src/renderer/features/chat/presentation/reactions/components/ReactIcon';

// The asset folder is gitignored and filled only on a dev machine: tests choose which files exist.
const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/features/chat/presentation/reactions/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

afterEach(() => {
  cleanup();
  assets.urls.clear();
});

const icon = () => render(<ReactIcon reactKey="heart" size={16} />).container.querySelector('[data-react-key="heart"]')!;

describe('ReactIcon, builtin still', () => {
  it('prefers idle.svg over idle.webp', () => {
    assets.urls.set('heart/idle.svg', '/assets/heart-idle.svg');
    assets.urls.set('heart/idle.webp', '/assets/heart-idle.webp');
    expect(icon().querySelector('img')?.getAttribute('src')).toBe('/assets/heart-idle.svg');
  });

  it('draws idle.webp when the build has no svg', () => {
    assets.urls.set('heart/idle.webp', '/assets/heart-idle.webp');
    expect(icon().querySelector('img')?.getAttribute('src')).toBe('/assets/heart-idle.webp');
  });

  it('draws the glyph when the build has neither', () => {
    const el = icon();
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toBe('❤️');
  });

  it('draws an svg through <img> only (never as inline markup), and falls back to the glyph if it fails to load', () => {
    assets.urls.set('heart/idle.svg', '/assets/heart-idle.svg');
    const el = icon();
    expect(el.querySelector('svg')).toBeNull();
    fireEvent.error(el.querySelector('img')!);
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toBe('❤️');
  });
});
