/** Where the downloaded parts of the react catalogue are kept, by sha256 (desktop: files; web: Cache Storage). */
export interface ReactPartFiles {
  has(sha256: string): Promise<boolean>;
  /** Stores the bytes under their sha256 (a second save of the same sha256 is harmless) and returns the `localPath`. */
  save(sha256: string, bytes: Uint8Array): Promise<string>;
  /** The address a pill draws an image part from (desktop `media://r/<sha256>`, web an object URL). */
  url(localPath: string): string;
  /** A Lottie part's JSON, to hand to a renderer. */
  text(localPath: string): Promise<string>;
  /** Desktop: the saved parts (by sha256) and the temp files an interrupted save left. Absent (web): no cleanup. */
  list?(): Promise<{ parts: string[]; temps: string[] }>;
  /** Desktop: deletes one saved part or temp file by the name `list` gave; anything else, or a name already gone, is left alone. */
  remove?(name: string): Promise<void>;
}
