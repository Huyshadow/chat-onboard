import { AttachmentActionError, type DesktopAttachmentActions, type DesktopAttachmentDeps } from './attachment-action-ports';

export function createDesktopAttachmentActions<C = void>(deps: DesktopAttachmentDeps<C>): DesktopAttachmentActions<C> {
  // A page can ask for a dialog without any user action; one at a time keeps it from stacking them.
  let dialogOpen = false;
  async function withDialog<T>(open: () => Promise<T>): Promise<T> {
    if (dialogOpen) throw new AttachmentActionError('busy');
    dialogOpen = true;
    try {
      return await open();
    } finally {
      dialogOpen = false;
    }
  }

  return {
    async attach(input, context) {
      if (!deps.configured()) throw new AttachmentActionError('not_configured');
      const source = await withDialog(() => deps.pickSource(input.convId));
      if (!source) return { clientMsgId: null, queued: false };
      const file = await deps.inspect(source);
      if (!file || file.size < 1) throw new AttachmentActionError('unreadable');
      if (file.size > deps.maxBytes) throw new AttachmentActionError('too_large');
      const { clientMsgId } = await deps.submit({ convId: input.convId, caption: input.caption ?? '', clientMsgId: input.clientMsgId, ts: input.ts, source, file }, context);
      return { clientMsgId, queued: true };
    },

    async saveAttachment(mediaId, context) {
      const media = await deps.resolveMedia(mediaId, context);
      if (!media) throw new AttachmentActionError('not_found');
      const destination = await withDialog(() => deps.pickDestination(media.name));
      if (!destination) return { saved: false };
      const outcome = await media.export(destination);
      if (outcome !== 'saved') throw new AttachmentActionError(outcome);
      return { saved: true };
    },
  };
}
