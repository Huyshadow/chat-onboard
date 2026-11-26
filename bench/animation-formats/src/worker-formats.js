// Off-main-thread Lottie: lottie-web's official canvas-worker build. One shared Web Worker
// renders every animation into a transferred OffscreenCanvas; the main thread keeps a proxy.
import lottieWorker from 'lottie-web/build/player/lottie_canvas_worker';

// Count drawn frames on the first instance of a run only. All Lottie instances share one render
// loop (main thread or worker), so one instance's rate is the loop's rate, and the worker build
// posts a message per event, so listening on every instance would add main-thread work.
export function sampleFrames(ctx, anim) {
  if (ctx.sampled) return;
  ctx.sampled = true;
  anim.addEventListener('enterFrame', () => { ctx.frames++; });
}

export const lottieWorkerFormat = {
  // OffscreenCanvas 2D: Chrome 69+, Safari 17+. The build falls back to the main thread
  // without it, which would make the row look like plain "Lottie canvas".
  supported: () => typeof OffscreenCanvas !== 'undefined' && 'transferControlToOffscreen' in HTMLCanvasElement.prototype,
  prepare: (src) => ({ text: new TextDecoder().decode(src.bytes), frames: 0 }),
  release() {},
  mount(ctx, parent, size, { loop }) {
    const box = document.createElement('div');
    box.style.width = box.style.height = `${size}px`;
    parent.appendChild(box);
    const anim = lottieWorker.loadAnimation({
      container: box, renderer: 'canvas', loop, autoplay: true,
      animationData: JSON.parse(ctx.text),
      rendererSettings: { clearCanvas: true },
    });
    sampleFrames(ctx, anim);
    return {
      ready: new Promise((res) => anim.addEventListener('DOMLoaded', res)),
      destroy() { anim.destroy(); box.remove(); },
    };
  },
};
