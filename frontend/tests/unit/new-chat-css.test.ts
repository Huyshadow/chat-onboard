import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// happy-dom has no layout, so the dialog's sizes are asserted on the rules that carry them. The measured boxes are the
// e2e suite's check.
const css = readFileSync(path.resolve('src/renderer/features/chat/presentation/conversations/new-chat.css'), 'utf8');

/** The declarations of the first rule that opens with `selector {`. */
function rule(selector: string, from = 0): string {
  const start = css.indexOf(`${selector} {`, from);
  if (start < 0) throw new Error(`no ${selector} rule`);
  return css.slice(start, css.indexOf('}', start));
}

describe('New chat dialog styles', () => {
  it('gives .chat-hit (Close and chip remove) a 44px hit area', () => {
    const hit = rule('.chat-hit::after');
    expect(hit).toMatch(/min-width:\s*44px/);
    expect(hit).toMatch(/min-height:\s*44px/);
  });

  it('draws the controls at the canvas size: Close 36px, chip remove 24px', () => {
    expect(rule('.chat-dialog-close')).toMatch(/(?<![-\w])height:\s*36px/);
    expect(rule('.chat-chip-remove')).toMatch(/(?<![-\w])height:\s*24px/);
  });

  it('puts the search placeholder on --text-muted, the field being on --background', () => {
    expect(rule('.chat-dialog .chat-dialog-search input::placeholder')).toMatch(/color:\s*var\(--text-muted\)/);
    expect(rule('.chat-dialog-search')).toMatch(/background:\s*var\(--background\)/);
  });

  it('fills the window as a sheet below 560px', () => {
    const sheet = rule('.chat-dialog', css.indexOf('@media (max-width: 559px)'));
    expect(sheet).toMatch(/width:\s*100%/);
    expect(sheet).toMatch(/(?<![-\w])height:\s*100%/);
    expect(sheet).toMatch(/border-radius:\s*0/);
  });

  it('draws the card as the canvas does: 16px radius, popover shadow, black-a50 scrim', () => {
    expect(rule('.chat-dialog')).toMatch(/border-radius:\s*16px/);
    expect(rule('.chat-dialog')).toMatch(/box-shadow:\s*var\(--shadow-popover\)/);
    expect(rule('.chat-dialog-scrim')).toMatch(/background:\s*var\(--black-a50\)/);
  });

  it('keeps the footer reachable: chips are capped, the card scrolls, header and footer stay pinned', () => {
    expect(rule('.chat-chips')).toMatch(/max-height:\s*\d+px/);
    // The scroller's padding holds the remove button's 44px hit area (6px past its 32px chip) so overflow does not clip it,
    // and the cap still shows three rows (112px) plus that padding.
    expect(Number(/(?<![-\w])padding:\s*(\d+)px/.exec(rule('.chat-chips'))?.[1])).toBeGreaterThanOrEqual(6);
    expect(Number(/max-height:\s*(\d+)px/.exec(rule('.chat-chips'))?.[1])).toBeGreaterThanOrEqual(124);
    expect(rule('.chat-chips')).toMatch(/overflow-y:\s*auto/);
    expect(rule('.chat-dialog')).toMatch(/overflow-y:\s*auto/);
    expect(rule('.chat-dialog > .chat-dialog-results')).toMatch(/min-height:\s*[1-9]\d*px/);
    for (const part of ['.chat-dialog-head', '.chat-dialog-foot']) {
      expect(rule(part)).toMatch(/position:\s*sticky/);
      expect(rule(part)).toMatch(/background:\s*var\(--surface\)/);
    }
    expect(rule('.chat-dialog-foot')).toMatch(/bottom:\s*0/);
    expect(rule('.chat-dialog-head')).toMatch(/top:\s*0/);
  });

  it('leaves .chat-pick to the empty thread: its hover tint and row padding there make the whole pane flash', () => {
    expect(css).not.toMatch(/\.chat-pick(?![-\w])/);
  });

  it('uses tokens for every colour', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });
});
