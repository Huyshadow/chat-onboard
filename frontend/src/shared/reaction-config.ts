// Which reaction renderer the page uses, how many animation workers it starts and whether the interaction stop policy is on.
// Read from `frontend/.env` (or the process env, which wins) at startup by the web server and the Electron main process, and
// handed to the page in its startup config, so changing a value needs a restart, not a rebuild (renderer benchmark spec, Wiring).
//
//   REACTION_RENDERER=<kind>      default thorvg-worker
//   REACTION_WORKERS=<0..16>      default 2; 0 = the same engine on the main thread
//   REACTION_INTERACT_STOP=0|1    default 0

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
  interactStop: boolean;
}

export const DEFAULT_REACTION_CONFIG: ReactionConfig = { renderer: 'thorvg-worker', workers: 2, interactStop: false };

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
  const stop = env.REACTION_INTERACT_STOP;
  if (stop !== undefined && stop !== '') {
    if (stop === '0' || stop === '1') config.interactStop = stop === '1';
    else warn(`REACTION_INTERACT_STOP=${stop} is not 0 or 1`);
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
    && typeof v.interactStop === 'boolean') {
    return { renderer: v.renderer, workers: v.workers as number, interactStop: v.interactStop };
  }
  return DEFAULT_REACTION_CONFIG;
}
