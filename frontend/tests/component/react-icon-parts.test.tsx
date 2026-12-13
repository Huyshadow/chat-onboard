// react asset sync, Task 9: a pill draws the part the device downloaded (`partUrl(idle)`), the placeholder when there is none.
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatViewReact } from '../../src/shared/domain/chat-view';
import { FrameCatalogue, ReactIcon } from '../../src/renderer/features/chat/presentation/reactions/components/ReactIcon';
import { ReactPartSourceContext, type ReactPartSource } from '../../src/renderer/features/chat/presentation/reactions/part-source';

const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/lib/reaction-anim/assets/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

afterEach(() => {
  cleanup();
  assets.urls.clear();
});

const SHA = 'ef'.repeat(32);
const row = (key: string, parts: ChatViewReact['parts'], ownerId: string | null = 'bob'): ChatViewReact => ({ id: key, key, name: key, ownerId, rev: 1, deleted: false, stillMediaId: null, parts });
function source(over: Partial<ReactPartSource> = {}) {
  const missingCalls: unknown[][] = [];
  const s: ReactPartSource = { url: (lp) => `blob:${lp}`, text: async () => '', missing: (k, p, o) => { missingCalls.push(o ? [k, p, o] : [k, p]); }, ...over };
  return { s, missingCalls };
}
const mount = (key: string, rows: ChatViewReact[] | undefined, src: ReactPartSource) => render(
  <ReactPartSourceContext.Provider value={src}>
    <FrameCatalogue.Provider value={rows}><ReactIcon reactKey={key} size={16} /></FrameCatalogue.Provider>
  </ReactPartSourceContext.Provider>,
);

describe('ReactIcon draws parts', () => {
  it('a downloaded idle draws the URL the source gives', () => {
    const { s, missingCalls } = source();
    const { container } = mount('mine-x', [row('mine-x', { idle: `r/${SHA}` })], s);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(`blob:r/${SHA}`);
    expect(missingCalls).toEqual([]);
  });

  it('no idle localPath: the placeholder, no network wait, and a miss reported (the page source then asks the device to download it)', () => {
    const { s, missingCalls } = source();
    const { container } = mount('mine-x', [row('mine-x', {})], s);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[data-react-placeholder]')).not.toBeNull();
    expect(missingCalls).toEqual([['mine-x', 'idle']]); // the real source keeps one line per key and part for the page's life
  });

  it('a bundled: idle draws the build\'s file; a replaced bar react (row without localPath) does not', () => {
    assets.urls.set('heart/idle.webp', '/assets/heart/idle.webp');
    const { s } = source();
    expect(mount('heart', [row('heart', { idle: 'bundled:heart/idle' }, null)], s).container.querySelector('img')?.getAttribute('src')).toBe('/assets/heart/idle.webp');
    cleanup();
    const replaced = mount('heart', [row('heart', {}, null)], s).container;
    expect(replaced.querySelector('img')).toBeNull();
    expect(replaced.textContent).toBe('❤️'); // a seeded key falls back to its glyph, never to the stale bundled file
  });

  it('bundled before first sync: no catalogue row draws a bar react from the bundle, any other key gets the placeholder, nothing throws', () => {
    assets.urls.set('heart/idle.webp', '/assets/heart/idle.webp');
    const { s } = source();
    expect(mount('heart', undefined, s).container.querySelector('img')?.getAttribute('src')).toBe('/assets/heart/idle.webp');
    cleanup();
    const other = mount('mine-y', [], s).container;
    expect(other.querySelector('img')).toBeNull();
    expect(other.querySelector('[data-react-placeholder]')).not.toBeNull();
    cleanup();
    expect(mount('fire', [], s).container.querySelector('img')).toBeNull(); // not a bar react: no bundled file, its glyph
  });

  it('a part the page cannot name yet draws once the source says it can (web: the object URL)', async () => {
    let ready: (() => void) | null = null;
    let url: string | null = null;
    const { s } = source({ url: () => url, whenUrlReady: (_lp, cb) => { ready = cb; return () => { ready = null; }; } });
    const { container } = mount('mine-x', [row('mine-x', { idle: `r/${SHA}` })], s);
    expect(container.querySelector('img')).toBeNull();
    expect(ready).not.toBeNull();
    url = 'blob:made';
    await act(async () => { ready!(); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:made');
  });

  it('a failed image falls back to the placeholder', () => {
    const { s } = source();
    const { container } = mount('mine-x', [row('mine-x', { idle: `r/${SHA}` })], s);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[data-react-placeholder]')).not.toBeNull();
  });

  it('a downloaded still that fails to load is reported as a missing file; drawn again once it is downloaded again', () => {
    const { s, missingCalls } = source();
    const view = mount('mine-x', [row('mine-x', { idle: `r/${SHA}` })], s);
    fireEvent.error(view.container.querySelector('img')!);
    expect(missingCalls).toEqual([['mine-x', 'idle', { missingFile: true }]]);
    // The chat side cleared the path (file gone), then saved the same bytes again: the same URL draws.
    view.rerender(
      <ReactPartSourceContext.Provider value={s}>
        <FrameCatalogue.Provider value={[row('mine-x', {})]}><ReactIcon reactKey="mine-x" size={16} /></FrameCatalogue.Provider>
      </ReactPartSourceContext.Provider>,
    );
    view.rerender(
      <ReactPartSourceContext.Provider value={s}>
        <FrameCatalogue.Provider value={[row('mine-x', { idle: `r/${SHA}` })]}><ReactIcon reactKey="mine-x" size={16} /></FrameCatalogue.Provider>
      </ReactPartSourceContext.Provider>,
    );
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(`blob:r/${SHA}`);
  });

  it('desktop: a still whose file failed draws again on the next catalogue update, though its row reads the same (the same file saved again)', () => {
    const { s } = source();
    const view = mount('mine-x', [row('mine-x', { idle: `r/${SHA}` })], s);
    fireEvent.error(view.container.querySelector('img')!);
    expect(view.container.querySelector('img')).toBeNull();
    // The page only sees the end state: the same path, in a new catalogue.
    view.rerender(
      <ReactPartSourceContext.Provider value={s}>
        <FrameCatalogue.Provider value={[row('mine-x', { idle: `r/${SHA}` })]}><ReactIcon reactKey="mine-x" size={16} /></FrameCatalogue.Provider>
      </ReactPartSourceContext.Provider>,
    );
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(`blob:r/${SHA}`);
  });

  it('web: a still the cache did not have is read again on the next catalogue update, and drawn once it is there', async () => {
    let calls = 0;
    let url: string | null = null;
    const { s } = source({
      url: () => url,
      whenUrlReady: (_lp, ready, gone) => {
        calls += 1;
        const first = calls === 1;
        queueMicrotask(() => { if (first) gone?.(); else { url = `blob:r/${SHA}`; ready(); } });
        return () => undefined;
      },
    });
    const view = mount('mine-x', [row('mine-x', { idle: `r/${SHA}` })], s);
    await act(async () => undefined);
    expect(view.container.querySelector('img')).toBeNull();
    view.rerender(
      <ReactPartSourceContext.Provider value={s}>
        <FrameCatalogue.Provider value={[row('mine-x', { idle: `r/${SHA}` })]}><ReactIcon reactKey="mine-x" size={16} /></FrameCatalogue.Provider>
      </ReactPartSourceContext.Provider>,
    );
    await act(async () => undefined);
    expect(calls).toBe(2);
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(`blob:r/${SHA}`);
  });

  it('a bundled still that fails to load is not a missing file (the build has it)', () => {
    assets.urls.set('heart/idle.webp', '/assets/heart/idle.webp');
    const { s, missingCalls } = source();
    const { container } = mount('heart', [row('heart', { idle: 'bundled:heart/idle' }, null)], s);
    fireEvent.error(container.querySelector('img')!);
    expect(missingCalls).toEqual([]);
  });

  it('web: a saved part the cache no longer has (evicted) is reported as a missing file', async () => {
    const { s, missingCalls } = source({ url: () => null, whenUrlReady: (_lp, _ready, gone) => { queueMicrotask(() => gone?.()); return () => undefined; } });
    mount('mine-x', [row('mine-x', { idle: `r/${SHA}` })], s);
    await act(async () => undefined);
    expect(missingCalls).toEqual([['mine-x', 'idle', { missingFile: true }]]);
  });
});
