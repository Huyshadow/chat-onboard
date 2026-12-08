import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatViewReact, ChatViewReactUpload } from '@shared/domain/chat-view';
import { CustomReactDialog, type CustomReactSubmit } from './CustomReactDialog';
import { CustomReacts, FrameCatalogue } from './ReactIcon';

interface Props {
  me: string | null;
  catalogue: readonly ChatViewReact[] | undefined;
  uploads: readonly ChatViewReactUpload[] | undefined;
  submit(pick: CustomReactSubmit): Promise<boolean>;
  dismiss(uploadId: string): void;
  remove(reactKey: string): void;
  children: ReactNode;
}

export function CustomReactControls({ me, catalogue, uploads, submit, dismiss, remove, children }: Props) {
  const [dialog, setDialog] = useState<{ replacesKey?: string } | null>(null);
  const submitting = useRef(false);
  const custom = useMemo(() => me === null ? null : ({
    me,
    ...(uploads && { uploads }),
    onAdd: (replacesKey?: string) => setDialog(replacesKey === undefined ? {} : { replacesKey }),
    onDismiss: dismiss,
    onDelete: remove,
  }), [me, uploads, dismiss, remove]);

  async function upload(pick: CustomReactSubmit) {
    if (submitting.current) return;
    submitting.current = true;
    try {
      if (await submit(pick)) setDialog((current) => current === dialog ? null : current);
    } finally {
      submitting.current = false;
    }
  }

  return (
    <FrameCatalogue.Provider value={catalogue}>
      <CustomReacts.Provider value={custom}>
        {children}
        {dialog && me !== null && (
          <div className="chat-dialog-scrim" onKeyDown={(event) => { if (event.key === 'Escape') setDialog(null); }}>
            <CustomReactDialog {...dialog} onClose={() => setDialog(null)} onSubmit={(pick) => void upload(pick)} />
          </div>
        )}
      </CustomReacts.Provider>
    </FrameCatalogue.Provider>
  );
}
