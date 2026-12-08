# `motion.div`: how it works inside (checked 6 Dec 2026)

Source: `~/Desktop/Onboarding_Project/motion` (shallow clone of github.com/motiondivision/motion, commit 00dc9a0 = **v15.0.1**, 4 Dec 2026). The package was called `framer-motion`; the import is now `import { motion } from "motion/react"`. Paths below are relative to `packages/`.

## Short version

`motion.div` is a normal `<div>` rendered once by React. After that, animations **do not go through React**. Each `motion.div` gets a *VisualElement*, a small object that holds one *MotionValue* per animated style (`x`, `opacity`, …) and writes them straight to `element.style` inside Motion's own `requestAnimationFrame` loop. When it can, Motion gives the animation to the browser (WAAPI, `element.animate()`). That runs on the compositor thread, so it stays smooth even when JS is busy. Layout animations (`layout`, `layoutId`) use FLIP: measure before, measure after, then animate a `transform` from the old box to the new one.

So: React re-renders only when props change. A 60 fps animation causes **0 React renders**.

## 1. What `motion.div` actually is

| Step | What happens | Code |
|---|---|---|
| `motion` | A JS `Proxy`. Reading `motion.div` calls `createMotionComponent("div")` once and caches the result in a `Map`. `motion.create(MyComp)` wraps your own component. | `framer-motion/src/render/components/create-proxy.ts`, `components/motion/proxy.ts` |
| Component | `MotionDOMComponent` reads `MotionConfigContext`, builds a `MotionContext` (parent/child variant tree), makes a *visual state* (initial values), creates the VisualElement, then renders the real tag through `useRender` with a merged ref. | `framer-motion/src/motion/index.tsx` |
| First paint | `initial` values are turned into inline `style` during render, so the first frame (and SSR) is already correct. There's no flash. v15 renders `opacity: 0` as `0.001` on mount. | `render/html/use-html-visual-state`, CHANGELOG 15.0.0 |
| Props split | Motion-only props (`animate`, `whileHover`, `transition`, …) are removed. The rest go to the DOM (`valid-prop.ts`). | `framer-motion/src/motion/utils/valid-prop.ts` |

## 2. Lifecycle hooks (when things run)

From `framer-motion/src/motion/utils/use-visual-element.ts`:

1. **Render**: create the VisualElement once (`useRef`), with parent, presence context, `reducedMotion`, `skipAnimations`. If `layout` is on, also create a projection node.
2. **`useInsertionEffect`**: `visualElement.update(props)` gives it the new props before any layout effect.
3. **`useLayoutEffect`**: `updateFeatures()` (mount gestures, drag, layout…) + `scheduleRenderMicrotask()`.
4. **`useEffect`**: `animationState.animateChanges()`. This compares new `animate`/`while*` props with the old ones and starts animations. (Exception: SSR "optimised appear" hand-off runs in the layout effect instead.)

## 3. The engine: MotionValue → VisualElement → frame loop

- **MotionValue** (`motion-dom/src/value/index.ts`): one value with `get/set/velocity` and subscribers. `useMotionValue`, `useSpring`, `useTransform` hand you these. If you pass `style={{ x: mv }}`, updates skip React fully.
- **VisualElement** (`motion-dom/src/render/VisualElement.ts`, 849 lines): `values: Map<key, MotionValue>` + `latestValues` object. When a value changes, it calls `scheduleRender()`, which only marks the element dirty and asks for one flush per frame. Many values changing still mean one `style` write per element per frame.
- **Frame loop** (`motion-dom/src/frameloop/batcher.ts`, `order.ts`): one shared rAF loop for the whole page, in fixed steps:
  `setup → read → resolveKeyframes → preUpdate → update → preRender → render → postRender`.
  All DOM reads happen before all DOM writes, so there's no layout thrashing between elements. The `delta` between frames is capped at 40 ms, so a long stall doesn't make things jump. The loop sleeps when nothing is scheduled. You can use it yourself: `import { frame } from "motion"` → `frame.read(...)`, `frame.render(...)`.
- **Render** (`render/html/utils/build-styles.ts`, `build-transform.ts`): independent transforms `x, y, scale, rotate…` are combined into one `transform` string in a fixed order (`translate → scale → rotate → skew`). Then it's `element.style.transform = ...`.

## 4. Which animation runs: JS or browser (WAAPI)

Defaults (`motion-dom/src/animation/utils/default-transitions.ts`):

| Value | Default transition |
|---|---|
| `x, y, rotate…` | spring, stiffness 500, damping 25 (a little bounce) |
| `scale*` | spring, stiffness 550, critically damped (no bounce to 0) |
| 3+ keyframes | tween, 0.8 s |
| everything else (opacity, colors…) | tween 0.3 s, ease `[0.25, 0.1, 0.35, 1]` |

**Can it go to WAAPI?** (`animation/waapi/supports/waapi.ts`, `utils/accelerated-values.ts`)
- Only for `opacity`, `clipPath`, `filter`, `transform`. Browser-only colors (`oklch`, `lab`…) are forced to WAAPI because JS can't parse them. Other colors stay in JS: WAAPI mixes in sRGB and JS mixes in linear space, so an interrupted animation would jump.
- Blocked by: `onUpdate`, `transformTemplate`, `type: "inertia"`, `repeatDelay`, `repeatType: "mirror"`, `damping: 0`, values that need a custom mixer, and elements in another window (popups).
- **Springs work on WAAPI too.** Motion samples the spring and sends it as a CSS `linear()` easing (`waapi/utils/linear.ts`, `easing/map-easing.ts`).

**New in v15: transform groups + "adaptive acceleration"** (`animation/waapi/transforms/TransformAnimation.ts`, `groups.ts`)
- `x`, `scale`, `rotate` all write the single `transform` property. When they share timing (same `animate` call or variant), Motion composes them into **one** WAAPI `transform` animation on the compositor. If timing differs (for example a hover tween joins a loop), the group *demotes* to the main thread, and returns when it can.
- Motion measures each frame's busy time on the main thread (rAF + a `MessageChannel` probe + a 4 ms timer probe). It splits that time into its own work, browser rendering, and other scripts. If ≥ 6 elements repaint every frame, transforms are kept on the main thread so they're rastered together. But if *other scripts* are blocking frames (busy > 1.25 × frame), transforms move back to the compositor. The layer cap is 2000 on desktop and 100 on touch (`layerLimits`).
- Takeaway: you don't choose. You get the smooth path when you animate `opacity`/`transform` with plain transitions and no `onUpdate`.

## 5. Gestures and variants

- Priority when several states want the same value (`motion-dom/src/render/utils/variant-props.ts`):
  `animate < whileInView < whileFocus < whileHover < whileTap < whileDrag < whilePinch < exit`. When a gesture ends, the value goes back to the next active layer down.
- Variants flow down the `MotionContext` tree: children with `variants` but no `animate` follow the parent's label. `staggerChildren` / `delayChildren` / `when: "beforeChildren"` belong in the parent `transition`.
- Hover uses pointer events and ignores touch-emulated hover. `whileInView` uses one pooled `IntersectionObserver` (v15).

## 6. Layout animations (`layout`, `layoutId`)

`motion-dom/src/projection/node/create-projection-node.ts` (3,324 lines) + `framer-motion/src/motion/features/layout/MeasureLayout.tsx`.

1. **Before** React commits: `MeasureLayout.getSnapshotBeforeUpdate` → `projection.willUpdate()` measures the old box (`updateSnapshot`).
2. React commits the new layout.
3. **After**: `componentDidUpdate` → `root.didUpdate()` measures the new box (`updateLayout`). Then `calcProjection` computes a delta (translate + scale) that makes the new box look like the old one, and animates that delta to zero.
4. **Scale correction**: scaling distorts `borderRadius` and `boxShadow`, so they are re-computed every frame (`projection/styles/scale-border-radius.ts`). Children of a scaled parent get the inverse transform so they don't stretch.
5. `layoutId`: two different elements with the same id. The new one starts from the old one's box (shared element transition). v15 mounts it as `initial={false}` so it doesn't play its entrance.

Costs: measuring forces a layout (`getBoundingClientRect`) on every node in the tree that changed. In long lists, `layout` on every row is expensive. Put it only on the rows that move, or use `layout="position"`.

## 7. Exit animations (`AnimatePresence`)

- React removes a child immediately. `AnimatePresence` keeps the old element rendered, runs its `exit`, then really removes it. Each child needs a stable `key`.
- `mode`: `"sync"` (default, enter and exit together), `"wait"` (exit, then enter), `"popLayout"` (the exiting one is taken out of the flow with `position: absolute` so the others move at once. Pair it with `layout`).
- v15 sets `inert` on exiting elements, so clicks and focus can't reach them.
- **CSP warning:** `popLayout` injects a `<style>` tag (`components/AnimatePresence/PopChild.tsx:206`). With our Electron CSP `style-src 'self'` this is blocked unless you set `<MotionConfig nonce="…">` and allow that nonce. The other modes only use `element.style`/WAAPI, which CSP allows.

## 8. Bundle size and loading

- `motion.div` loads every feature (~34 kB gz historically). `m.div` + `<LazyMotion features={domAnimation}>` starts at ~4.6 kB and loads features later (`render/dom/features-{min,animation,max,drag,layout}.ts`). `LazyMotion strict` throws if someone uses `motion.*` inside.
- v15: `layout` and `drag` are fetched on demand, about 30% smaller first bundle.

## 9. Need-to-know rules (for our chat UI)

1. **Animate `transform` and `opacity` only** (`x`, `y`, `scale`, `opacity`). Animating `height`, `width`, `top` or `margin` is layout work on every frame. For "grow from nothing" use `layout` or `height: "auto"` (Motion measures it, but it is JS-driven).
2. **Keep animations out of React state.** Use `useMotionValue` / `useSpring` / `animate()`. Calling `setState` every frame defeats the design.
3. **`onUpdate` turns off the compositor path** for that element. Use it only when you need it.
4. **Respect reduced motion:** `<MotionConfig reducedMotion="user">` turns off transform/layout animation but keeps opacity. Our `chat.css` already has a `prefers-reduced-motion` block, so keep both in sync.
5. **Lists:** stable `key`s, `AnimatePresence initial={false}` so the history doesn't animate on open, and `layout` only where it's needed. Lists with virtualization + `layout` need care: unmounted rows have no snapshot.
6. **Exit needs a direct child** of `AnimatePresence` with a key. A wrapper component must pass its ref or `usePresence` through.
7. **CSP:** avoid `mode="popLayout"` and the `AnimateView`/view-transition helpers (`view/utils/css.ts`), or provide a `nonce`.
8. **Debug:** `MotionGlobalConfig.skipAnimations = true` (tests), `MotionGlobalConfig.useManualTiming` (stepped frames, which forces everything to JS). Chrome DevTools → Animations panel shows the WAAPI ones. JS ones don't appear there.

## 10. Fit with this repo

- `frontend/` has **no Motion dependency today**. Our motion is CSS transitions only (`research_notes/Chromium animation for React chat/repo_integration.md`). Reactions use the ThorVG/Lottie renderer, not DOM animation.
- Electron 43 / Chromium 150 supports WAAPI, `linear()` easing and scroll timelines, so the accelerated path is fully available.
- If we add it: `m` + `LazyMotion` to keep the renderer bundle small, use `MotionConfig reducedMotion="user"`, and check it in the **packaged** build (dev mode relaxes the CSP).

## Unknowns

- No benchmark run yet. The claims about smoothness come from reading the code, not from measurements in our app.
- Bundle sizes in §8 are Motion's published numbers, not measured on v15.0.1.
- The clone is shallow (1 commit), so there's no `git log` history for when each piece changed. The CHANGELOG covers that.
