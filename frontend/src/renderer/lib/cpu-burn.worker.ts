// "CPU off" stress test (lib/stress.ts): one of these per core spins until told to stop, so only the GPU compositor
// keeps up. No timer inside the loop: a busy worker never reads its messages, so the loop checks the deadline it was given.

self.onmessage = (event: MessageEvent<{ until: number }>) => {
  const { until } = event.data;
  let sink = 0;
  while (performance.timeOrigin + performance.now() < until) sink += Math.sqrt(sink + 1);
  self.postMessage(sink);
};
