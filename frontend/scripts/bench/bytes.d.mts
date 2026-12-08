export interface Bytes { raw: number; gz: number; br: number }
export interface KindBytes { kind: string; set: 'lottie' | 'sprite'; code: Bytes | null; clips: Bytes | null; total?: Bytes; missing?: string }
export function measureBytes(dir: string): { dir: string; kinds: KindBytes[]; shipped: Bytes };
export function renderBytes(m: ReturnType<typeof measureBytes>, opts: { build: string }): string;
