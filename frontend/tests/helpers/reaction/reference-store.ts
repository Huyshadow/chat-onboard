// The store moved to the app (src/chat/application/frame-store.ts): the react engine runs on it in production.
export * from '../../../src/chat/application/frame-store';
export type { FrameStore as ReferenceStore } from '../../../src/chat/application/frame-store';
export { createFrameStore as createReferenceStore } from '../../../src/chat/application/frame-store';
