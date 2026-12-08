# `motion.div` code walkthrough: the 9 points, with the real code (6 Dec 2026)

Companion to `2026-12-06-motion-div-deep-dive.md`. Each point shows the code that does it, so you can open the file and read it yourself.
Clone: `~/Desktop/Onboarding_Project/motion` (v15.0.1, commit 00dc9a0). All paths are under `packages/`.

---

## 1. How it starts: a Proxy, a cached component, initial styles on the first render

**`framer-motion/src/render/components/create-proxy.ts:39-79`**
```ts
const componentCache = new Map<string, any>()
...
return new Proxy(deprecatedFactoryFunction, {
    get: (_target, key: string) => {          // key = "div", "span", ...
        if (key === "create") return factory
        if (!componentCache.has(key)) {
            componentCache.set(key, factory(key))   // createMotionComponent("div")
        }
        return componentCache.get(key)!
    },
})
```
`motion.div` is not a fixed export. It's a property read on a Proxy. The first read builds the component, and every later read returns the same one, so React sees a stable component type.

**`framer-motion/src/render/dom/use-render.ts:34-68`**
```ts
const visualProps = useVisualProps(props, latestValues, isStatic, Component)
const filteredProps = filterProps(props, typeof Component === "string", ...)
return createElement(Component, { ...filteredProps, ...visualProps, ref, children })
```
`latestValues` comes from the `initial` prop (or from `animate` when `initial={false}`). `useHTMLProps` turns them into the `style` object, so the first HTML already has the start position. No flash, and SSR works. `filterProps` removes the Motion-only props (`animate`, `whileHover`…) so they never reach the DOM.

---

## 2. When it animates: in `useEffect`, by comparing props

**`framer-motion/src/motion/utils/use-visual-element.ts`**
| Line | Hook | Does |
|---|---|---|
| 111 | `useInsertionEffect` | `visualElement.update(props)`: new props go in first |
| ~165 | `useLayoutEffect` | `updateFeatures()`, `scheduleRenderMicrotask()` |
| 176-179 | `useEffect` | `visualElement.animationState?.animateChanges()` |

**`motion-dom/src/render/utils/animation-state.ts:89-260`**: `animateChanges()`
- For each animation type, it resolves the target values (`resolvedValues`) and compares them with `prevResolvedValues` (line 230-237).
- Only keys whose value changed get a new animation. Keys that were removed (line 254 `removedKeys`) animate back to the next layer down or to the base value.

Why there are 0 React renders: after `animateChanges()` starts an animation, everything from there on is MotionValue → VisualElement → `element.style`. Nothing calls `setState`.

---

## 3. Frame loop: one loop, reads before writes, one write per element per frame

**`motion-dom/src/frameloop/order.ts`**
```ts
["setup", "read", "resolveKeyframes", "preUpdate", "update", "preRender", "render", "postRender"]
```
**`motion-dom/src/frameloop/batcher.ts`** (`processBatch`)
```ts
state.delta = useDefaultElapsed ? 1000/60 : Math.max(Math.min(timestamp - state.timestamp, 40), 1)
setup.process(state); read.process(state); ... render.process(state); postRender.process(state)
if (runNextFrame && allowKeepAlive) scheduleNextBatch(processBatch)   // sleeps when idle
```
The 40 ms cap means a long stall (GC, a heavy React commit) advances the animation by at most 40 ms, so it doesn't jump.

**One write per element**, `motion-dom/src/node/MotionNode.ts:412-439`
```ts
requestFlush() {
    if (this.isScheduled) return          // already queued this frame → no-op
    this.isScheduled = true
    batch.nodes.length || this.step(batch.flush, false, true)
    batch.nodes.push(this)
}
flush() {
    this.isScheduled = false
    if (this.isAllPending) { this.isAllPending = false; this.queueAll() }
    for (let i = 0; i < numPending; i++) pending[i]()   // writes
}
```
`VisualElement.scheduleRender` (`render/VisualElement.ts:591-595`) only calls `requestFlush()`. With 5 values changing in one frame, the element is still flushed once, in the `render` step (comment at `MotionNode.ts:181`).

**Transform string**, `motion-dom/src/render/utils/keys-transform.ts:4` + `render/html/utils/build-transform.ts:10-30`
Order: `perspective → x → y → z → translate* → scale* → rotate* → skew*`. `x` becomes `translateX(...)`. Every element uses the same order, so `x` and `scale` never fight over `transform`.

---

## 4. JS or browser: who decides

**The branch**, `motion-dom/src/animation/animate/multi-value.ts:319-343`
```ts
if (canAnimateValue && !track.isTransform && supportsBrowserAnimation(options)) {
    const timing = waapiTiming(options, plan.base.ease)
    if (timing) {
        try { return parent.pool(track, value.owner!.current as Element, timing) }  // WAAPI
        catch {}
    }
}
track.init()                                                                         // JS
```
Transforms (`track.isTransform`) skip this branch and take the group path (point 5).

**The rules**, `motion-dom/src/animation/waapi/supports/waapi.ts`
- Line 28: `supportsWaapi()` needs `Element.prototype.animate` and no manual timing.
- Lines 32-45 `canAccelerateOptions`: **no** `onUpdate`, **no** `transformTemplate`, **not** `type: "inertia"`, no custom mixer.
- Lines 73-88: the element must be `HTMLElement`/`SVGElement` of *this* window, with no `repeatDelay`, no `repeatType: "mirror"`, and `damping !== 0`.
- `utils/accelerated-values.ts`: `opacity`, `clipPath`, `filter`, `transform`. Colors are left out on purpose (sRGB vs linear mixing would jump when interrupted).

**Springs on the compositor**, `motion-dom/src/animation/generators/spring.ts:496-509` + `waapi/utils/linear.ts`
```ts
toString: () => {
    const easingDuration = Math.min(calcGeneratorDuration(generator), maxGeneratorDuration)
    const easing = generateLinearEasing(p => generator.next(easingDuration * p).value, easingDuration, 30)
    return easingDuration + "ms " + easing     // e.g. "620ms linear(0, 0.12, 0.38, ...)"
}
```
The spring is simulated once in JS, sampled every 10 ms, and given to the browser as CSS `linear(...)`. After that the browser runs it with no JS per frame.

---

## 5. New in v15: transform groups + adaptive acceleration

**`motion-dom/src/animation/waapi/transforms/TransformAnimation.ts`** (header comment, ~line 45-60): `x`, `scale` and `rotate` all write `transform`. If they share timing, they become one WAAPI `transform` animation. Different timing → `demote()` to the main thread, and back to the compositor when timing is shared again (`MultiValueAnimation.ts:164` `canAccelerateTransform`).

**`motion-dom/src/animation/waapi/transforms/groups.ts`**
- `repaintLimit = 6`: from 6 elements repainting every frame, transforms may be held on the main thread so they're rastered together.
- `layerLimits = { computer: 2000, touch: 100, max: 500 }`: compositor layer budget. `(pointer:coarse)` = touch.
- `judge()`: each frame it measures Motion's work, the browser's render (via a `MessageChannel` ping) and other scripts (a 4 ms `setTimeout` probe that runs late when blocked). If frames are > 1.25× normal **because of other scripts**, it moves transforms to the compositor (`move(true)`). After enough calm frames it moves them back, waiting twice as long each time.

What it means for you: you don't configure any of this. Just keep to `transform`/`opacity` without `onUpdate`.

---

## 6. Gesture priority

**`motion-dom/src/render/utils/variant-props.ts:3-12`**
```ts
["animate", "whileInView", "whileFocus", "whileHover", "whileTap", "whileDrag", "whilePinch", "exit"]
```
**`animation-state.ts:46`** walks it **reversed** (`exit` first). A key already claimed by a higher type is protected, so lower types don't animate it. When `whileHover` ends, its keys go back to whatever `whileInView`/`animate` says (the `removedKeys` logic, point 2).

Example: `animate={{ scale: 1 }} whileHover={{ scale: 1.1 }} whileTap={{ scale: 0.95 }}`. Pressing while hovering gives 0.95. Releasing gives 1.1. Leaving gives 1.

---

## 7. `layout` / `layoutId`: FLIP

**Before React commits**, `framer-motion/src/motion/features/layout/MeasureLayout.tsx:176-228`
```ts
getSnapshotBeforeUpdate(prevProps) {
    ...
    if (drag || prevProps.layoutDependency !== layoutDependency || layoutDependency === undefined || ...)
        projection.willUpdate()        // measure OLD box
    else
        this.safeToRemove()
```
`getSnapshotBeforeUpdate` is the only React hook that runs after render but before the DOM changes. That's why this is a class component.
Tip: pass `layoutDependency={x}` and Motion only measures when `x` changes. That's a big saving in lists.

**After**, `MeasureLayout.tsx:230-234` → `projection.root!.didUpdate()`.

**The math**, `motion-dom/src/projection/node/create-projection-node.ts`
| Line | Method | Does |
|---|---|---|
| 931 | `willUpdate` | marks the tree, takes snapshots (`updateSnapshot` 1206) |
| 1097 | `didUpdate` | measures new layout (`updateLayout` 1262), using `resetTransform` 1327 first |
| 1789 | `calcProjection` | delta (translate + scale) old box → new box |
| 2233 | `startAnimation` | animates that delta to 0 |

Scale correction: `projection/styles/scale-border-radius.ts` (radius recomputed as %), `default-scale-correctors.ts` (also `boxShadow`).
Cost: every `willUpdate` → `getBoundingClientRect` on each node in the tree = forced layout.

---

## 8. CSP: `popLayout` injects `<style>`

**`framer-motion/src/components/AnimatePresence/PopChild.tsx:181-212`**
```ts
element.setAttribute("inert", "")                 // v15: exiting element is inert
...
const style = doc.createElement("style")
if (nonce) style.nonce = nonce                    // from <MotionConfig nonce>
(root ?? doc.head).appendChild(style)
insertPopRule(style.sheet)                         // position:absolute!important; width/height...
```
With `style-src 'self'` (no nonce, no `'unsafe-inline'`), the `<style>` is blocked. The exiting element then doesn't pop out, and the list jumps instead of sliding.
Fix: avoid `mode="popLayout"`, or add `'nonce-XYZ'` to the CSP and `<MotionConfig nonce="XYZ">`.
Other `<style>` writers: `components/AnimateView/hooks/use-reset-view-transitions.ts:9`, `motion-dom/src/view/utils/css.ts:12` (view transitions).

---

## 9. Bundle size: what `motion` vs `m` + `LazyMotion` load

**`framer-motion/src/render/components/motion/feature-bundle.ts`**: `motion.*` gets everything:
```ts
Object.assign({}, animations, gestureAnimations, drag, layout)
```
**`framer-motion/src/render/dom/features-*.ts`**
| Bundle | Contents | Use for |
|---|---|---|
| `domMin` | renderer + `animate`/`exit` | simple enter/exit |
| `domAnimation` | + hover/tap/focus/inView | most UI |
| `domMax` | + `drag` + `layout` | reorder, shared layout |

```tsx
import { LazyMotion, domAnimation } from "motion/react"
import * as m from "motion/react-m"
<LazyMotion features={domAnimation} strict>     {/* strict: throws if a motion.* sneaks in */}
  <m.div animate={{ opacity: 1 }} />
</LazyMotion>
// or load later: features={() => import("./features").then(r => r.default)}
```
`framer-motion/src/components/LazyMotion/index.tsx:46`. Sizes are Motion's published numbers. We haven't measured them on v15. To measure real sizes, the repo has `yarn measure` (`dev/inc/bundlesize.mjs`) and `yarn size` (`dev/inc/size-scenarios.mjs`).

---

## Try it yourself (fastest way to see all this)

```bash
cd ~/Desktop/Onboarding_Project/motion
yarn && yarn build            # monorepo (lerna + turbo)
yarn dev                      # playgrounds in dev/{react,react-19,html,next,remix}
yarn measure                  # real bundle sizes
```
In Chrome DevTools: **Animations** panel = WAAPI ones (opacity/transform/spring as `linear()`). **Performance** panel = JS ones show up as `processBatch` inside rAF. If an animation is missing from the Animations panel, it's running in JS. Check point 4's rules.
