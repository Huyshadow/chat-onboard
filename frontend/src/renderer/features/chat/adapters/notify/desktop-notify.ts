// The Electron window shows the window's Notification as an OS notification, so the desktop uses the same adapter as the web
// page (web-notify.ts): one implementation, one place for the "only when granted, never ask" rule (spec §8.7).
export { createReactNotify, type NotificationApi } from './web-notify';
