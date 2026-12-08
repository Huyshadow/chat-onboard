import { describe, expect, it } from 'vitest';
import { createKnownConversations } from '@renderer/features/chat/application/directory/known-conversations';

describe('known conversations', () => {
  it('starts empty', () => {
    expect(createKnownConversations().ids()).toEqual(new Set());
  });

  it('lists what the directory says', () => {
    const known = createKnownConversations();
    known.listed([1, 2]);
    expect(known.ids()).toEqual(new Set([1, 2]));
  });

  it('trusts a new chat at once', () => {
    const known = createKnownConversations();
    known.listed([1]);
    known.trust(2);
    expect(known.ids()).toEqual(new Set([1, 2]));
  });

  it('keeps a trusted chat the list includes', () => {
    const known = createKnownConversations();
    known.listed([1]);
    known.trust(2);
    known.listed([1, 2]);
    expect(known.ids()).toEqual(new Set([1, 2]));
  });

  it('drops a trusted chat a later list lacks', () => {
    const known = createKnownConversations();
    known.trust(2);
    known.listed([1]);
    expect(known.ids()).toEqual(new Set([1]));
  });

  it('a list that arrives with nothing trusted leaves later trust alone', () => {
    const known = createKnownConversations();
    known.listed([1]);
    known.trust(2);
    expect(known.ids()).toEqual(new Set([1, 2]));
  });
});
