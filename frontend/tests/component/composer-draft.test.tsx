import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer, type ComposerProps } from '../../src/renderer/features/chat/presentation/composer/Composer';

afterEach(cleanup);

// Gate 4: a sent message is safe once its row commits. Until then the draft holds the text.
function fixture(result: Promise<unknown> = new Promise(() => {})) {
  const log: string[] = [];
  const access = {
    drafts: {
      load: async () => '',
      save: async (_convId: number, text: string) => { log.push(`save:${text}`); },
    },
    sender: {
      submit: ({ body }: { body: string }) => {
        log.push(`submit:${body}`);
        return { ok: true, key: 'k1', done: result.then((r) => ({ message: { convId: 1, body, key: 'k1' }, result: r })) };
      },
    },
    chat: {},
  } as unknown as ComposerProps['access'];
  const onError = vi.fn();
  const view = render(<Composer access={access} convId={1} onError={onError} />);
  const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
  return { log, onError, view, box, send: () => fireEvent.click(screen.getByRole('button', { name: 'Send' })) };
}

describe('Composer draft on Send', () => {
  it('saves the typed text as the draft before the hand-over, empties the box, never saves the empty box', async () => {
    const f = fixture();
    fireEvent.change(f.box(), { target: { value: 'hello' } });
    await act(async () => f.send());
    await waitFor(() => expect(f.box().value).toBe(''));
    expect(f.log).toEqual(['save:hello', 'submit:hello']);
    f.view.unmount();
    await act(async () => {});
    expect(f.log).toEqual(['save:hello', 'submit:hello']);
  });

  it('a save that fails for good puts the text back and shows an error', async () => {
    const f = fixture(Promise.resolve({ ok: false, error: { code: 'E_DB_UNAVAILABLE' } }));
    fireEvent.change(f.box(), { target: { value: 'hello' } });
    await act(async () => f.send());
    await waitFor(() => expect(f.box().value).toBe('hello'));
    expect(f.onError).toHaveBeenLastCalledWith(expect.any(String));
    expect(f.onError.mock.lastCall?.[0]).not.toBeNull();
  });
});
