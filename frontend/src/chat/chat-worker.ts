import { createPortLogger } from '../platform/port-logger';
import type { FromChat } from './adapters/port/port-protocol';
import { servedPort } from '../platform/port-router';
import { createChatRuntime, type DalPortEnd } from './runtime';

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
  const runtime = createChatRuntime({ post, log });
  port.on('message', (message) => {
    const isDal = typeof message.data === 'object' && message.data !== null && 'type' in message.data && message.data.type === 'dalPort';
    runtime.handle(message.data, isDal ? message.ports.map(dalPort) : message.ports.map(servedPort));
  });
  port.start();
  post({ type: 'ready' });
});
