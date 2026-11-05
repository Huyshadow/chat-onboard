import path from 'node:path';
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  MessageBoxSyncOptions,
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from 'electron';
import type { DialogPrompt } from '../adapters/ipc/handlers/chat';

/** Electron's dialog calls: sheet on a parent window, or free-standing without one. */
export interface ParentedDialog<W, O, R> {
  (parent: W, options: O): R;
  (options: O): R;
}

export function withParent<W, O, R>(parent: W | null | undefined, show: ParentedDialog<W, O, R>, options: O): R {
  return parent ? show(parent, options) : show(options);
}

export interface DialogLike<W> {
  showOpenDialog: ParentedDialog<W, OpenDialogOptions, Promise<OpenDialogReturnValue>>;
  showSaveDialog: ParentedDialog<W, SaveDialogOptions, Promise<SaveDialogReturnValue>>;
  showMessageBox: ParentedDialog<W, MessageBoxOptions, Promise<MessageBoxReturnValue>>;
  showMessageBoxSync(parent: W, options: MessageBoxSyncOptions): number;
}

export interface DialogsDeps<W> {
  dialog: DialogLike<W>;
  /** The window a dialog attaches to, if any. */
  parent(): W | null | undefined;
  downloadsDir(): string;
}

export interface Dialogs<W> {
  pickFile(prompt: DialogPrompt): Promise<string | null>;
  pickFolder(): Promise<string | null>;
  pickSavePath(defaultName: string, prompt: DialogPrompt): Promise<string | null>;
  message(options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
  confirmDiscard(win: W): boolean;
}

export function createDialogs<W>(deps: DialogsDeps<W>): Dialogs<W> {
  // Looked up on every call, never captured: the e2e suite swaps dialog.showOpenDialog in the running app.
  const open = (options: OpenDialogOptions) => withParent(deps.parent(), deps.dialog.showOpenDialog, options);
  const save = (options: SaveDialogOptions) => withParent(deps.parent(), deps.dialog.showSaveDialog, options);
  return {
    async pickFile(prompt) {
      const result = await open({ ...prompt, properties: ['openFile'] });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async pickFolder() {
      const result = await open({ properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async pickSavePath(defaultName, prompt) {
      const result = await save({ ...prompt, defaultPath: path.join(deps.downloadsDir(), defaultName) });
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    message: (options) => withParent(deps.parent(), deps.dialog.showMessageBox, options),
    confirmDiscard(win) {
      // will-prevent-unload is decided when its listener returns, so the async dialog API cannot be used here.
      const choice = deps.dialog.showMessageBoxSync(win, {
        type: 'warning',
        buttons: ['Keep editing', 'Discard changes'],
        defaultId: 0,
        cancelId: 0,
        message: 'You have unsaved changes.',
        detail: 'Discard them and close?',
      });
      return choice === 1;
    },
  };
}
