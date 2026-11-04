# Reaction acceptance tests (pending)

`reaction-goals.spec.ts` lists future Playwright tests. They are deliberately
marked `fixme`: the app, protocol, reaction fixtures and measurement hooks do
not yet implement these scenarios. Removing `fixme` alone must fail. Replace
each placeholder with a real end-to-end test when the feature is built.

Run `pnpm exec playwright test tests/e2e/reaction-goals.spec.ts --list` to see
the cases. A skipped case is not evidence that its goal is met.

## Acceptance scenarios

- **Animation with noise:** animate reactions while generating concurrent chat,
  network and persistence activity. Sample visible renderer frames using
  `requestAnimationFrame` and observe main-thread long tasks for the whole
  workload. Assert at least 50 FPS and zero tasks longer than 50 ms. Record the
  noise workload, measurement interval, machine and runtime so results are
  reproducible; do not silently exclude stalled intervals.
- **Spam:** generate 20 reaction taps per second and count actual outgoing
  reaction requests, including retries, at the transport boundary. Assert no
  more than two requests per second and at least 50 FPS during the workload.
  Define the observation window and account for requests queued at its edges.
- **Multi-device:** connect independent devices to the same conversation and
  send uniquely identified reactions, including concurrent sends and retry or
  duplicate delivery. Compare the complete expected reaction set on every
  device, checking both missing and duplicate entries. Measure each reaction
  from send to visibility on all devices and assert the 95th percentile is at
  most one second. Use enough samples and report the sample count and method.
- **Offline to online (O2O):** disconnect a device, generate reactions on
  other devices, and reconnect with a backlog. Check catch-up responsiveness,
  confirm old reactions do not replay their animations, and ensure every
  reaction received while offline appears exactly once after catch-up. Include
  locally queued reactions if the eventual feature supports offline creation.
- **Shared DAL:** exercise the same reaction persistence contract through the
  desktop SQLite and web IndexedDB implementations. Write, read and restore
  reactions across an appropriate restart or reload; check correctness on both
  platforms and observe the renderer during DB activity for UI-thread tasks
  over 50 ms. Verify the DAL contract is shared, not merely similar UI output.

Before implementing the performance tests, choose and document repeatable
workload sizes, duration, FPS aggregation, catch-up lag threshold, request-rate
window and test hardware. These details are not specified by the product goals;
do not claim a performance target is verified until they are fixed and the
measurements run against the real application and relevant backend.
