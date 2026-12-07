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
//   REACTION_RECEIVE_COOLDOWN_MS=<0..60000>  default 2000; after a pill's received play ends it waits this long before the next
//   REACTION_RECEIVE_PLAY=trailing|restart   default trailing; restart = a newer received tap stops its pill's play at once (the old behavior)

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
  /** A newer received tap on a pill that is playing: `trailing` waits for the end, then plays the newest once; `restart` stops it and plays now. */
  receivePlay: ReceivePlay;
  /** After a pill's received play ends, the next waits this long (trailing only; the newest tap then plays once). 0 = none. */
  receiveCooldownMs: number;
}

export const RECEIVE_PLAYS = ['trailing', 'restart'] as const;
export type ReceivePlay = (typeof RECEIVE_PLAYS)[number];

export const DEFAULT_REACTION_CONFIG: ReactionConfig = { renderer: 'thorvg-worker', workers: 2, maxWorkers: 4, interactStop: false, receiveLimit: true, receivePlay: 'trailing', receiveCooldownMs: 2000 };

export const isRendererKind = (value: unknown): value is RendererKind => RENDERER_KINDS.includes(value as RendererKind);

/** An unset key is the default; an invalid one is the default too, with one `warn` naming it. */
export function parseReactionConfig(env: Record<string, string | undefined>, warn: (reason: string) => void = () => {}): ReactionConfig {
  const config = { ...DEFAULT_REACTION_CONFIG };
  const renderer = env.REACTION_RENDERER;
  if (renderer !== undefined && renderer !== '') {
    if (isRendererKind(renderer)) config.renderer = renderer;
    else warn(`REACTION_RENDERER=${renderer} is not a renderer kind`);
  }
  const workers = env.REACTION_WORKERS;
  if (workers !== undefined && workers !== '') {
    const n = Number(workers);
    if (Number.isInteger(n) && n >= 0 && n <= MAX_REACTION_WORKERS) config.workers = n;
    else warn(`REACTION_WORKERS=${workers} is not 0..${MAX_REACTION_WORKERS}`);
  }
  const max = env.REACTION_WORKERS_MAX;
  if (max !== undefined && max !== '') {
    const n = Number(max);
    if (Number.isInteger(n) && n >= 0 && n <= MAX_REACTION_WORKERS) config.maxWorkers = n;
    else warn(`REACTION_WORKERS_MAX=${max} is not 0..${MAX_REACTION_WORKERS}`);
  }
  const stop = env.REACTION_INTERACT_STOP;
  if (stop !== undefined && stop !== '') {
    if (stop === '0' || stop === '1') config.interactStop = stop === '1';
    else warn(`REACTION_INTERACT_STOP=${stop} is not 0 or 1`);
  }
  const receive = env.REACTION_RECEIVE_LIMIT;
  if (receive !== undefined && receive !== '') {
    if (receive === '0' || receive === '1') config.receiveLimit = receive === '1';
    else warn(`REACTION_RECEIVE_LIMIT=${receive} is not 0 or 1`);
  }
  const cooldown = env.REACTION_RECEIVE_COOLDOWN_MS;
  if (cooldown !== undefined && cooldown !== '') {
    const n = Number(cooldown);
    if (Number.isInteger(n) && n >= 0 && n <= 60_000) config.receiveCooldownMs = n;
    else warn(`REACTION_RECEIVE_COOLDOWN_MS=${cooldown} is not 0..60000`);
  }
  const strategy = env.REACTION_RECEIVE_PLAY;
  if (strategy !== undefined && strategy !== '') {
    if ((RECEIVE_PLAYS as readonly string[]).includes(strategy)) config.receivePlay = strategy as ReceivePlay;
    else warn(`REACTION_RECEIVE_PLAY=${strategy} is not ${RECEIVE_PLAYS.join(' or ')}`);
  }
  return config;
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
  const v = value as Partial<ReactionConfig> | null | undefined;
  if (v && isRendererKind(v.renderer) && Number.isInteger(v.workers) && (v.workers as number) >= 0 && (v.workers as number) <= MAX_REACTION_WORKERS
    && Number.isInteger(v.maxWorkers) && (v.maxWorkers as number) >= 0 && (v.maxWorkers as number) <= MAX_REACTION_WORKERS
    && typeof v.interactStop === 'boolean' && typeof v.receiveLimit === 'boolean' && RECEIVE_PLAYS.includes(v.receivePlay as ReceivePlay)
    && Number.isInteger(v.receiveCooldownMs) && (v.receiveCooldownMs as number) >= 0 && (v.receiveCooldownMs as number) <= 60_000) {
    return { renderer: v.renderer, workers: v.workers as number, maxWorkers: v.maxWorkers as number, interactStop: v.interactStop, receiveLimit: v.receiveLimit, receivePlay: v.receivePlay as ReceivePlay, receiveCooldownMs: v.receiveCooldownMs as number };
  }
  return DEFAULT_REACTION_CONFIG;
}
