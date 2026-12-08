// A Chrome trace read in chunks (CDP IO.read), one event at a time: a busy page's trace (a reaction storm with no share)
// grows past the longest string Node can hold, so the whole text is never joined and parsed at once. Feed each chunk to
// `push`; every complete event of the `traceEvents` array (or of a bare top-level array) comes back parsed.

export class TraceEventStream<T = unknown> {
  private depth = 0;
  private inString = false;
  private escaped = false;
  /** The depth an event object opens at: one under the first array. */
  private eventDepth = -1;
  private current: string[] = [];
  private start = -1;

  constructor(private readonly onEvent: (event: T) => void) {}

  push(chunk: string): void {
    this.start = this.current.length > 0 ? 0 : -1;
    for (let i = 0; i < chunk.length; i += 1) {
      const c = chunk[i]!;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === '\\') this.escaped = true;
        else if (c === '"') this.inString = false;
        continue;
      }
      if (c === '"') {
        this.inString = true;
      } else if (c === '{' || c === '[') {
        this.depth += 1;
        if (c === '[' && this.eventDepth < 0) this.eventDepth = this.depth + 1;
        else if (c === '{' && this.depth === this.eventDepth) this.start = i;
      } else if (c === '}' || c === ']') {
        if (c === '}' && this.depth === this.eventDepth && this.start >= 0) {
          this.current.push(chunk.slice(this.start, i + 1));
          this.onEvent(JSON.parse(this.current.join('')) as T);
          this.current = [];
          this.start = -1;
        }
        this.depth -= 1;
      }
    }
    // An event still open at the chunk's end: keep its text for the next chunk.
    if (this.start >= 0) this.current.push(chunk.slice(this.start));
  }
}
