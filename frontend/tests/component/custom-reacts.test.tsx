// v1/5 Task 4: the "My reacts" tab, the "+" tile and the custom react dialog (spec §6.5).
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithReactions, setReactionConfig } from '../helpers/reaction/reaction-factory';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';
import type { ChatViewReact } from '../../src/shared/domain/chat-view';
import { FramePicker } from '../../src/renderer/features/chat/presentation/reactions/components/FramePicker';
import { CustomReacts, FrameCatalogue, ReactIcon, ReactStillUrl } from '../../src/renderer/features/chat/presentation/reactions/components/ReactIcon';
import { CustomReactDialog, CUSTOM_REACT_ACCEPT } from '../../src/renderer/features/chat/presentation/reactions/components/CustomReactDialog';
import { MAX_REACT_BYTES } from '../../src/shared/domain/chat-domain';
import { renderLottieStill } from '../../src/renderer/lib/reaction-anim/engines/thorvg-worker-renderer';
import { renderSvgStill } from '../../src/renderer/lib/reaction-anim/engines/svg-still';

vi.mock('../../src/renderer/lib/reaction-anim/assets/reaction-assets', () => ({ reactionAsset: () => null }));
vi.mock('../../src/renderer/lib/reaction-anim/engines/thorvg-worker-renderer', () => ({
  renderLottieStill: vi.fn(),
}));
vi.mock('../../src/renderer/lib/reaction-anim/engines/svg-still', () => ({ renderSvgStill: vi.fn() }));
afterEach(cleanup);
// REACTION_MY_REACTS is off by default; these tests are about the tab, so they turn it on.
beforeEach(() => setReactionConfig({ ...DEFAULT_REACTION_CONFIG, myReacts: true }));
afterEach(() => setReactionConfig());

const MEDIA = '00000000-0000-4000-8000-00000000000a';
const react = (id: string, key: string, over: Partial<ChatViewReact> = {}): ChatViewReact => ({
  id, key, name: key, ownerId: null, rev: 1, deleted: false, stillMediaId: null, ...over,
});
const catalogue: ChatViewReact[] = [
  react('00000000-0000-7000-8000-000000000001', 'like'),
  react('00000000-0000-7000-8000-000000000002', 'heart'),
  react('m1', 'mine-1', { ownerId: 'me', name: 'Party', stillMediaId: MEDIA }),
  react('m2', 'mine-gone', { ownerId: 'me', name: 'Gone', deleted: true }),
  react('b1', 'bobs', { ownerId: 'bob', name: 'Bobs' }),
];

function renderPicker(onAdd = vi.fn(), onTap = vi.fn()) {
  renderWithReactions(
    <ReactStillUrl.Provider value={(id) => `/api/media/${id}`}>
      <FrameCatalogue.Provider value={catalogue}>
        <CustomReacts.Provider value={{ me: 'me', onAdd }}>
          <FramePicker disabled={false} mine={false} onTap={onTap} onClear={() => undefined} />
        </CustomReacts.Provider>
      </FrameCatalogue.Provider>
    </ReactStillUrl.Provider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
  return { onAdd, onTap, menu: () => screen.getByRole('menu', { name: 'Pick a reaction' }) };
}

describe('custom reacts in the picker', () => {
  it('REACTION_MY_REACTS=0 (the default): the panel has no My reacts tab', () => {
    setReactionConfig();
    renderPicker();
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    expect(screen.getByRole('tab', { name: 'All' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'My reacts' })).toBeNull();
  });

  it('My reacts tab lists only mine, hides deleted', () => {
    const { menu, onTap } = renderPicker();
    const items = () => within(menu()).getAllByRole('menuitem').map((i) => i.getAttribute('aria-label'));
    expect(items()).toEqual(['Like', 'Heart']); // All = the builtins
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    fireEvent.click(screen.getByRole('tab', { name: 'My reacts' }));
    expect(items()).toEqual(['Party', 'Add custom react']);
    // Mine draws its downloaded still; a tap names its react key like any other (v1/4).
    expect(within(menu()).getByRole('menuitem', { name: 'Party' }).querySelector('img')?.getAttribute('src')).toBe(`/api/media/${MEDIA}`);
    fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Party' }));
    expect(onTap).toHaveBeenCalledWith('mine-1');
  });

  it('+ opens dialog', () => {
    const { onAdd } = renderPicker();
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    fireEvent.click(screen.getByRole('tab', { name: 'My reacts' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add custom react' }));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('a custom react not downloaded yet (or unknown) draws a placeholder', () => {
    renderWithReactions(
      <FrameCatalogue.Provider value={[react('x', 'pending', { ownerId: 'bob' })]}>
        <ReactIcon reactKey="pending" size={16} />
        <ReactIcon reactKey="never-heard" size={16} />
      </FrameCatalogue.Provider>,
    );
    expect(document.querySelectorAll('[data-react-placeholder]')).toHaveLength(2);
    expect(document.querySelector('img')).toBeNull();
  });
});

describe('custom react dialog', () => {
  const file = (name: string, type: string, size = 10) => {
    const f = new File([new Uint8Array(1)], name, { type });
    Object.defineProperty(f, 'size', { value: size });
    return f;
  };
  const choose = (label: RegExp, f: File) => fireEvent.change(screen.getByLabelText(label), { target: { files: [f] } });

  it('SVG/JSON only', async () => {
    const onSubmit = vi.fn();
    renderWithReactions(<CustomReactDialog onSubmit={onSubmit} onClose={() => undefined} />);
    expect((screen.getByLabelText(/^File/) as HTMLInputElement).accept).toBe(CUSTOM_REACT_ACCEPT);
    choose(/^File/, file('photo.jpg', 'image/jpeg'));
    expect(screen.getByRole('alert').textContent).toBe('Pick an SVG or Lottie JSON file.');
    for (const old of [file('party.png', 'image/png'), file('party.gif', 'image/gif')]) {
      choose(/^File/, old);
      expect(screen.getByRole('alert').textContent).toBe('Pick an SVG or Lottie JSON file.');
    }
    choose(/^File/, file('huge.svg', 'image/svg+xml', MAX_REACT_BYTES + 1));
    expect(screen.getByRole('alert').textContent).toBe('The file is larger than 10 MB.');
    expect((screen.getByRole('button', { name: 'Upload' }) as HTMLButtonElement).disabled).toBe(true);
    const svg = file('party.svg', 'image/svg+xml');
    const still = file('party.png', 'image/png');
    vi.mocked(renderSvgStill).mockResolvedValueOnce(still);
    choose(/^File/, svg);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    // An SVG brings its still too, rendered here (the server renders no SVG).
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ file: svg, name: 'party', still }));
    expect(renderSvgStill).toHaveBeenCalledWith(svg, expect.any(AbortSignal));
  });

  it('renders a Lottie still automatically and submits it with the animation', async () => {
    const onSubmit = vi.fn();
    renderWithReactions(<CustomReactDialog replacesKey="c1" onSubmit={onSubmit} onClose={() => undefined} />);
    const json = file('dance.json', 'application/json');
    const still = file('dance.png', 'image/png');
    vi.mocked(renderLottieStill).mockResolvedValueOnce(still);
    choose(/^File/, json);
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ file: json, name: 'dance', still, replacesKey: 'c1' }));
    expect(renderLottieStill).toHaveBeenCalledWith(json, expect.any(AbortSignal));
  });

  it('keeps the dialog open when the still cannot be rendered', async () => {
    const onSubmit = vi.fn();
    vi.mocked(renderLottieStill).mockRejectedValueOnce(new Error('invalid animation'));
    renderWithReactions(<CustomReactDialog onSubmit={onSubmit} onClose={() => undefined} />);
    choose(/^File/, file('broken.json', 'application/json'));
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not render a preview from this Lottie file.');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('checks the UTF-8 name length before uploading', () => {
    const onSubmit = vi.fn();
    renderWithReactions(<CustomReactDialog onSubmit={onSubmit} onClose={() => undefined} />);
    choose(/^File/, file('party.svg', 'image/svg+xml'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '猫'.repeat(22) } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(screen.getByRole('alert').textContent).toBe('Use a name of at most 64 bytes.');
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
