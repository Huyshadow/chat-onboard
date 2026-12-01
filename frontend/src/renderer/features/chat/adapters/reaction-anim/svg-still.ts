import { MAX_REACT_STILL_BYTES } from '@shared/limits';

// The same square as a Lottie's frame 0 (reaction-lottie.worker STILL_SIZE).
const STILL_SIZE = 256;

/**
 * An SVG react's still (Ruling R4: the server renders no SVG): the image drawn through an <img>, so its scripts never
 * run, fitted into a transparent square and saved as a PNG.
 */
export async function renderSvgStill(file: File, signal: AbortSignal): Promise<File> {
  const url = URL.createObjectURL(new Blob([file], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    signal.throwIfAborted();
    const w = img.naturalWidth || STILL_SIZE;
    const h = img.naturalHeight || STILL_SIZE;
    const scale = Math.min(STILL_SIZE / w, STILL_SIZE / h);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = STILL_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas for the SVG still');
    ctx.drawImage(img, (STILL_SIZE - w * scale) / 2, (STILL_SIZE - h * scale) / 2, w * scale, h * scale);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    signal.throwIfAborted();
    if (!png || png.type !== 'image/png' || png.size === 0 || png.size > MAX_REACT_STILL_BYTES) {
      throw new Error('Invalid SVG still PNG');
    }
    return new File([png], file.name.replace(/\.svg$/i, '') + '.png', { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(url);
  }
}
