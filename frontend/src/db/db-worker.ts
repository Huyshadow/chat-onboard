import { createPortLogger } from '../platform/port-logger';
import { servedPort } from '../platform/port-router';
import type { FromDb } from './adapters/control/control-protocol';
import { createDbRuntime } from './runtime';

// The first parent message carries the control port; everything after rides it.
process.parentPort.once('message', (event) => {
  const port = event.ports[0];
  if (!port) {
    process.exit(2);
  }
  const post = (message: FromDb) => port.postMessage(message);
  const log = createPortLogger(post);
  const runtime = createDbRuntime({ post, log });
  port.on('message', (message) => runtime.handle(message.data, message.ports.map(servedPort)));
  port.start();
  post({ type: 'ready' });
});
