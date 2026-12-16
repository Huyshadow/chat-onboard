import { createPortLogger } from '../platform/port-logger';
import type { FromChat } from './adapters/port/port-protocol';
import { servedPort } from '../platform/port-router';
import { createChatRuntime, type DalPortEnd } from './runtime';
import { useRemoteMediaBase } from './adapters/media/base-url';

function dalPort(port: Electron.MessagePortMain): DalPortEnd {
  return {
    postMessage: (message) => port.postMessage(message),
    addEventListener: (_type, listener) => port.on('message', (event) => listener({ data: event.data })),
    start: () => port.start(),
    close: () => port.close(),
    onClose: (listener) => port.on('close', listener),
  };
}

// The first parent message carries the port; everything after rides the port.
process.parentPort.once('message', (event) => {
  const port = event.ports[0];
  if (!port) {
    process.exit(2);
    return;
  }
  const post = (message: FromChat) => port.postMessage(message);
  const log = createPortLogger(post);
  // Main sets both when the app uses a remote server (remote-server.ts); the worker inherits its environment.
  useRemoteMediaBase(process.env.CHAT_CORE_URL || null);
  const runtime = createChatRuntime({ post, log, ...(process.env.CHAT_RELAY_URL && { relayUrl: process.env.CHAT_RELAY_URL }) });
  port.on('message', (message) => {
    const isDal = typeof message.data === 'object' && message.data !== null && 'type' in message.data && message.data.type === 'dalPort';
    runtime.handle(message.data, isDal ? message.ports.map(dalPort) : message.ports.map(servedPort));
  });
  port.start();
  post({ type: 'ready' });
});
