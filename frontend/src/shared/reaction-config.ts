// Which reaction renderer the page uses, how many animation workers it starts and whether the interaction stop policy is on.
// Read from `frontend/.env` (or the process env, which wins) at startup by the web server and the Electron main process, and
// handed to the page in its startup config, so changing a value needs a restart, not a rebuild (renderer benchmark spec, Wiring).
//
//   REACTION_RENDERER=<kind>      default thorvg-worker
//   REACTION_WORKERS=<0..16>      default 2; 0 = the same engine on the main thread
//   REACTION_WORKERS_MAX=<0..16>  default 4; above REACTION_WORKERS the pool grows under a wave of plays and shrinks when
//                                 idle (never past half the CPU cores); equal to it (or below) = a fixed pool
//   REACTION_INTERACT_STOP=0|1    default 0
//   REACTION_RECEIVE_LIMIT=0|1    default 1; 0 = received reacts play without the page's share (the bench's "before")
//   REACTION_RECEIVE_LATEST=0|1   default 1; while the share is full the latest refused tap is held and plays when a slot frees;
//                                 0 = every refused tap is dropped
//   REACTION_RECEIVE_COOLDOWN_MS=<0..60000>  default 2000; after a pill's received play ends it waits this long before the next
//   REACTION_RECEIVE_PLAY=trailing|restart   default trailing; restart = a newer received tap stops its pill's play at once (the old behavior)
//   REACTION_RECEIVE_BIG_WAIT_MS=<0..10000>  default 2000; a received long press waits this long for the one big slot, then plays as a
//                                            tap (the small share), so a burst of long presses never turns into a queue of big plays
//
// When a received tap may play (receive-rules.ts). REACTION_SCROLL_RULES=0 and REACTION_ADAPTIVE_REST=0 are the rules before them (A/B):
//   REACTION_SCROLL_RULES=0|1                 default 1; 0 = a pill plays as soon as half of it is seen, whatever the scroll, and
//                                             a play that leaves the screen runs to its end
//   REACTION_SCROLL_SPEED_LIMIT_PX_S=<1..100000>  default 800; no new play starts while the thread scrolls this fast
//   REACTION_SCROLL_SETTLE_MS=<80..2000>      default 100; after the last fast scroll event, plays wait this long (a trackpad's
//                                             coast sends events 50-80 ms after the finger lifts, hence the floor)
//   REACTION_DWELL_MS=<0..2000>               default 100; half of the pill on screen this long, counted from when the scroll got slow
//   REACTION_OFFSCREEN_STOP_MS=<100..5000>    default 100; a received play whose pill is fully off screen this long stops (an
//                                             overscroll bounce is shorter, hence the floor)
//   REACTION_START_STAGGER_MS=<0..1000>       default 80; the pills that may play start one at a time, this far apart, so the plays a
//                                             fast scroll held back do not all start together when it stops; 0 = all at once
//   REACTION_ADAPTIVE_REST=0|1                default 1; 0 = the rest is always REACTION_RECEIVE_COOLDOWN_MS
//   REACTION_RECEIVE_REST_MIN_MS=<0..500>     default 300; the rest when the workers are calm (REACTION_RECEIVE_COOLDOWN_MS is the most)
//   REACTION_REST_BUSY_THRESHOLD=<0..1>       default 0.7; workers this busy (or more) rest the most
//   REACTION_REST_BUDGET_THRESHOLD=<0..1>     default 0.75; the page's received share this used (24 of 32 small) rests the most
//   REACTION_COUNT_BUMP=0|1                   default 1; a pill's count grows with a short CSS bump (no renderer, no worker, no share)
//   REACTION_MY_REACTS=0|1                    default 0; the picker's "My reacts" tab (custom react upload); off = the panel shows the builtins only
//
//   REACTION_WORKER_CLOCK=raf|timeout         default raf: a worker play draws on the worker's requestAnimationFrame (display frames,
//                                             still at most 60 fps); timeout = a 60 fps timer per play (8 Dec bench: raf ~25% less
//                                             worker CPU, play FPS min a few frames lower)
//
// The power ladder (renderer/lib/reaction-anim/core/power-ladder.ts): full, reduced or minimal from battery, heat, CPU and memory.
//   REACTION_POWER_LADDER=0|1                 default 0; 1 = the level follows the signals, 0 = always full
//   REACTION_POWER_ON_BATTERY=full|reduced    default reduced; the level on battery alone
//   REACTION_POWER_MEM_REDUCED_PCT=<0..50>    default 10; free memory under this percent of the total = reduced
//   REACTION_POWER_MEM_MINIMAL_PCT=<0..50>    default 5; under this = minimal
//   REACTION_POWER_UP_MS=<0..600000>          default 60000; better signals this long before the level climbs one step
//   REACTION_POWER_CPU_HOLD_MS=<0..60000>     default 10000; the page's CPU pressure counts a worse state only after it held this long
//                                             (a burst, the app's own start included, never drops the level); a better one at once
//                                             (the page's jank waits the same hold)
//   REACTION_POWER_JANK_SERIOUS_PCT=<0..100>  default 30; the page spent this percent of a 5 s window in long animation frames = reduced
//   REACTION_POWER_JANK_CRITICAL_PCT=<0..100> default 60; this percent = minimal (DevTools CPU throttling shows here, not in CPU pressure)
//   REACTION_POWER_OOM_MS=<0..3600000>        default 300000; after the window's renderer died out of memory it reloads at reduced this long
//   REACTION_POWER_REDUCED_SHARE=<0..32>      default 12; received small plays at once at reduced (full: 32)
//   REACTION_POWER_REDUCED_SMALL_CAP=<1..40>  default 20; small plays at once at reduced (full: 40)
//   REACTION_POWER_REDUCED_LOADED=<1..24>     default 12; clips each worker keeps loaded at reduced (full: 24)
//   REACTION_POWER_MINIMAL_SMALL_CAP=<1..40>  default 8; small plays at once at minimal (my own taps and the picker only)
//   REACTION_POWER_MINIMAL_LOADED=<1..24>     default 6; clips each worker keeps loaded at minimal

export const RENDERER_KINDS = [
  'thorvg-main', 'thorvg-worker', 'cached-blit-shared', 'lottie-svg', 'lottie-canvas', 'lottie-worker', 'raw-worker', 'raw-main', 'tlottie', 'js-sprite', 'css', 'static',
] as const;
export type RendererKind = (typeof RENDERER_KINDS)[number];

/** The kinds the renderer benchmark measures: each Lottie engine crossed with a drawing strategy. `css` (hover pop) and `static` are not measured. */
export const BENCH_KINDS: readonly RendererKind[] = [
  'thorvg-main', 'thorvg-worker', 'cached-blit-shared', 'lottie-svg', 'lottie-canvas', 'lottie-worker', 'raw-worker', 'raw-main', 'tlottie', 'js-sprite',
];

export const MAX_REACTION_WORKERS = 16;

export interface ReactionConfig {
  renderer: RendererKind;
  workers: number;
  /** The adaptive pool's ceiling; at or below `workers` the pool is fixed. */
  maxWorkers: number;
  interactStop: boolean;
  /** Received reacts take a slot of the page's share (RECEIVE_PLAYS_*); off = no share (the renderer's 40 is the only cap). */
  receiveLimit: boolean;
  /** The share full: the latest refused tap is held and plays when a slot frees (receive-budget.ts); off = every refused tap is dropped (marked played). */
  receiveLatest: boolean;
  /** A newer received tap on a pill that is playing: `trailing` waits for the end, then plays the newest once; `restart` stops it and plays now. */
  receivePlay: ReceivePlay;
  /** The most a pill rests after its received play ends (trailing only; the newest tap then plays once). 0 = no rest. */
  receiveCooldownMs: number;
  receiveBigWaitMs: number;
  /** The scroll speed gate, the dwell and the off-screen stop; off = a pill plays once half of it is seen. */
  scrollRules: boolean;
  scrollSpeedLimitPxS: number;
  scrollSettleMs: number;
  dwellMs: number;
  offscreenStopMs: number;
  /** Received plays start one at a time, this far apart (scroll rules only); 0 = no stagger. */
  startStaggerMs: number;
  /** The rest follows the load when a play ends (receiveRestMinMs calm .. receiveCooldownMs busy); off = always receiveCooldownMs. */
  adaptiveRest: boolean;
  receiveRestMinMs: number;
  restBusyThreshold: number;
  restBudgetThreshold: number;
  countBump: boolean;
  /** The picker's "My reacts" tab (my custom reacts, upload and manage); off for now. */
  myReacts: boolean;
  /** What paces a worker play's frames: a 60 fps timer, or the worker's requestAnimationFrame. */
  workerClock: WorkerClock;
  /** The power ladder: the level follows battery, heat, CPU and memory; off = always full. */
  powerLadder: boolean;
  powerOnBattery: PowerOnBattery;
  powerMemReducedPct: number;
  powerMemMinimalPct: number;
  powerUpMs: number;
  powerCpuHoldMs: number;
  powerJankSeriousPct: number;
  powerJankCriticalPct: number;
  powerOomMs: number;
  powerReducedShare: number;
  powerReducedSmallCap: number;
  powerReducedLoaded: number;
  powerMinimalSmallCap: number;
  powerMinimalLoaded: number;
}

export const WORKER_CLOCKS = ['timeout', 'raf'] as const;
export type WorkerClock = (typeof WORKER_CLOCKS)[number];

export const POWER_ON_BATTERY = ['full', 'reduced'] as const;
export type PowerOnBattery = (typeof POWER_ON_BATTERY)[number];

export const RECEIVE_PLAYS = ['trailing', 'restart'] as const;
export type ReceivePlay = (typeof RECEIVE_PLAYS)[number];

export const DEFAULT_REACTION_CONFIG: ReactionConfig = {
  renderer: 'thorvg-worker', workers: 2, maxWorkers: 4, interactStop: false, receiveLimit: true, receiveLatest: true, receivePlay: 'trailing', receiveCooldownMs: 2000, receiveBigWaitMs: 2000,
  scrollRules: true, scrollSpeedLimitPxS: 800, scrollSettleMs: 100, dwellMs: 100, offscreenStopMs: 100, startStaggerMs: 80,
  adaptiveRest: true, receiveRestMinMs: 300, restBusyThreshold: 0.7, restBudgetThreshold: 0.75, countBump: true, myReacts: false,
  workerClock: 'raf',
  powerLadder: false, powerOnBattery: 'reduced', powerMemReducedPct: 10, powerMemMinimalPct: 5, powerUpMs: 60_000, powerCpuHoldMs: 10_000, powerJankSeriousPct: 30, powerJankCriticalPct: 60, powerOomMs: 300_000,
  powerReducedShare: 12, powerReducedSmallCap: 20, powerReducedLoaded: 12, powerMinimalSmallCap: 8, powerMinimalLoaded: 6,
};

export const isRendererKind = (value: unknown): value is RendererKind => RENDERER_KINDS.includes(value as RendererKind);

// Each key: its env name, how a text value reads, and whether a value (from the env or over the wire) is valid.
interface Key { env: string; read(text: string): unknown; valid(value: unknown): boolean; says: string }
const int = (env: string, lo: number, hi: number): Key => ({
  env, read: Number, valid: (v) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi, says: `${lo}..${hi}`,
});
const share = (env: string): Key => ({
  env, read: (t) => (t.trim() === '' ? NaN : Number(t)), valid: (v) => typeof v === 'number' && v > 0 && v <= 1, says: 'above 0, at most 1',
});
const flag = (env: string): Key => ({ env, read: (t) => (t === '1' ? true : t === '0' ? false : t), valid: (v) => typeof v === 'boolean', says: '0 or 1' });
const KEYS: { [K in keyof ReactionConfig]: Key } = {
  renderer: { env: 'REACTION_RENDERER', read: (t) => t, valid: isRendererKind, says: 'a renderer kind' },
  workers: int('REACTION_WORKERS', 0, MAX_REACTION_WORKERS),
  maxWorkers: int('REACTION_WORKERS_MAX', 0, MAX_REACTION_WORKERS),
  interactStop: flag('REACTION_INTERACT_STOP'),
  receiveLimit: flag('REACTION_RECEIVE_LIMIT'),
  receiveLatest: flag('REACTION_RECEIVE_LATEST'),
  receivePlay: { env: 'REACTION_RECEIVE_PLAY', read: (t) => t, valid: (v) => RECEIVE_PLAYS.includes(v as ReceivePlay), says: RECEIVE_PLAYS.join(' or ') },
  receiveCooldownMs: int('REACTION_RECEIVE_COOLDOWN_MS', 0, 60_000),
  receiveBigWaitMs: int('REACTION_RECEIVE_BIG_WAIT_MS', 0, 10_000),
  scrollRules: flag('REACTION_SCROLL_RULES'),
  scrollSpeedLimitPxS: int('REACTION_SCROLL_SPEED_LIMIT_PX_S', 1, 100_000),
  scrollSettleMs: int('REACTION_SCROLL_SETTLE_MS', 80, 2_000),
  dwellMs: int('REACTION_DWELL_MS', 0, 2_000),
  offscreenStopMs: int('REACTION_OFFSCREEN_STOP_MS', 100, 5_000),
  startStaggerMs: int('REACTION_START_STAGGER_MS', 0, 1_000),
  adaptiveRest: flag('REACTION_ADAPTIVE_REST'),
  receiveRestMinMs: int('REACTION_RECEIVE_REST_MIN_MS', 0, 500),
  restBusyThreshold: share('REACTION_REST_BUSY_THRESHOLD'),
  restBudgetThreshold: share('REACTION_REST_BUDGET_THRESHOLD'),
  countBump: flag('REACTION_COUNT_BUMP'),
  myReacts: flag('REACTION_MY_REACTS'),
  workerClock: { env: 'REACTION_WORKER_CLOCK', read: (t) => t, valid: (v) => WORKER_CLOCKS.includes(v as WorkerClock), says: WORKER_CLOCKS.join(' or ') },
  powerLadder: flag('REACTION_POWER_LADDER'),
  powerOnBattery: { env: 'REACTION_POWER_ON_BATTERY', read: (t) => t, valid: (v) => POWER_ON_BATTERY.includes(v as PowerOnBattery), says: POWER_ON_BATTERY.join(' or ') },
  powerMemReducedPct: int('REACTION_POWER_MEM_REDUCED_PCT', 0, 50),
  powerMemMinimalPct: int('REACTION_POWER_MEM_MINIMAL_PCT', 0, 50),
  powerUpMs: int('REACTION_POWER_UP_MS', 0, 600_000),
  powerCpuHoldMs: int('REACTION_POWER_CPU_HOLD_MS', 0, 60_000),
  powerJankSeriousPct: int('REACTION_POWER_JANK_SERIOUS_PCT', 0, 100),
  powerJankCriticalPct: int('REACTION_POWER_JANK_CRITICAL_PCT', 0, 100),
  powerOomMs: int('REACTION_POWER_OOM_MS', 0, 3_600_000),
  powerReducedShare: int('REACTION_POWER_REDUCED_SHARE', 0, 32),
  powerReducedSmallCap: int('REACTION_POWER_REDUCED_SMALL_CAP', 1, 40),
  powerReducedLoaded: int('REACTION_POWER_REDUCED_LOADED', 1, 24),
  powerMinimalSmallCap: int('REACTION_POWER_MINIMAL_SMALL_CAP', 1, 40),
  powerMinimalLoaded: int('REACTION_POWER_MINIMAL_LOADED', 1, 24),
};
const FIELDS = Object.keys(KEYS) as (keyof ReactionConfig)[];

/** An unset key is the default; an invalid one is the default too, with one `warn` naming it. */
export function parseReactionConfig(env: Record<string, string | undefined>, warn: (reason: string) => void = () => {}): ReactionConfig {
  const config: Record<string, unknown> = { ...DEFAULT_REACTION_CONFIG };
  for (const field of FIELDS) {
    const key = KEYS[field];
    const text = env[key.env];
    if (text === undefined || text === '') continue;
    const value = key.read(text);
    if (key.valid(value)) config[field] = value;
    else warn(`${key.env}=${text} is not ${key.says}`);
  }
  return config as unknown as ReactionConfig;
}

/** Desktop: the main process passes the config to the page as one `additionalArguments` entry; the preload reads it back. */
export const REACTION_CONFIG_ARG = '--reaction-config=';
export const reactionConfigArg = (config: ReactionConfig): string => REACTION_CONFIG_ARG + JSON.stringify(config);
export function reactionConfigFromArgv(argv: readonly string[]): ReactionConfig {
  const arg = argv.find((a) => a.startsWith(REACTION_CONFIG_ARG));
  if (!arg) return DEFAULT_REACTION_CONFIG;
  try {
    return reactionConfigOf(JSON.parse(arg.slice(REACTION_CONFIG_ARG.length)));
  } catch {
    return DEFAULT_REACTION_CONFIG;
  }
}

/** The page side: a config that came over the wire is used only if every field is valid, else the default. */
export function reactionConfigOf(value: unknown): ReactionConfig {
  const v = value as Record<string, unknown> | null | undefined;
  if (!v || typeof v !== 'object' || !FIELDS.every((field) => KEYS[field].valid(v[field]))) return DEFAULT_REACTION_CONFIG;
  return Object.fromEntries(FIELDS.map((field) => [field, v[field]])) as unknown as ReactionConfig;
}
