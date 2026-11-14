# Animation techniques for a React chat UI, judged by how well they suit Chromium's compositor (as of Nov 2026)

## 1. Which techniques run on the compositor and which tick on the main thread with requestAnimationFrame (CSS transitions and keyframes, WAAPI, Motion, Motion One, react-spring, GSAP, AutoAnimate)?

### Takeaway
Only declarative browser animations (CSS transitions or `@keyframes`, and WAAPI `element.animate`) can run on the compositor. Even those qualify only when they animate compositor-friendly properties, mainly `transform` and `opacity`. Motion hands `opacity`, `transform`, `filter` and `clipPath` to WAAPI to get hardware acceleration. GSAP and react-spring tick JS values on requestAnimationFrame on the main thread, but react-spring writes to the DOM directly, so it skips React re-renders. AutoAnimate builds on WAAPI `KeyframeEffect`s.

### Cited Findings
- Motion: "Because Motion is built on WAAPI, it can also run hardware accelerated animations." `transform` and `opacity` "usually" run on the compositor. `filter`, `background-color`, `clip-path` and SVG are accelerated in some browsers or gaining support. Chrome and Firefox composite `filter`; Chrome is adding `background-color` and `clip-path`. — [Motion performance docs](https://motion.dev/docs/performance)
- Motion's source keeps a `Set` named `acceleratedValues` containing `opacity`, `clipPath`, `filter` and `transform`. Colours are deliberately excluded because WAAPI blends them in sRGB while Motion's JS sampler uses linear colour space, so an interrupted animation would visibly jump. — [motion source: accelerated-values.ts](https://raw.githubusercontent.com/motiondivision/motion/main/packages/motion-dom/src/animation/waapi/utils/accelerated-values.ts)
- Motion's independent transforms (`x`, `scale` and so on) "are hardware accelerated, just like animating `transform` directly". But "Animating a CSS variable isn't hardware accelerated, even when the variable is applied to `transform`." — [Motion performance docs](https://motion.dev/docs/performance)
- Motion says JS animations driven by `requestAnimationFrame` (it names GSAP and Motion's own JS path) "will always run on the main JS thread" and can jank when other JS is busy. — [Motion performance docs](https://motion.dev/docs/performance)
- Until recently, Chrome did not accelerate percentage-based transforms such as `translateX(100%)`. — [Motion performance docs](https://motion.dev/docs/performance)
- GSAP's ticker "updates the globalTimeline on every `requestAnimationFrame` event" and falls back to `setTimeout`. lagSmoothing is on by default (500ms threshold, 33ms adjusted lag). — [GSAP ticker docs](https://gsap.com/docs/v3/GSAP/gsap.ticker/)
- react-spring: an `animated` component "updates the element without causing a React render". It attaches a ref and is "able to directly change the DOM node imperatively". — [react-spring animated elements](https://www.react-spring.dev/docs/concepts/animated-elements)
- AutoAnimate: a custom animation plugin "must return a" `KeyframeEffect`, which is a WAAPI object. It animates only "immediate children of the parent element" when they are added, removed or moved. It needs unique React `key`s. It does not work well with `flex-grow: 1` children. It sets the parent to `position: relative` if the parent is static. — [AutoAnimate docs](https://auto-animate.formkit.com/)
- web.dev: "Where possible, restrict animations to `opacity` and `transform`". "Avoid any property that triggers layout or paint unless it's absolutely necessary." — [web.dev animations guide](https://web.dev/articles/animations-guide)

### Inferences
- In a chat UI, Motion's `animate`/`initial` on `opacity` and `x`/`y`/`scale` gets the WAAPI and compositor path, which suits message enter, modals and drawers. Animating colours, CSS variables or `layout` falls back to main-thread work. Layout animations are covered under Q3.
- react-spring and GSAP are fine when the main thread is idle. During heavy work, such as a large message batch rendering or JSON parsing, their animations jank. CSS or WAAPI on transform and opacity keeps running.
- AutoAnimate does WAAPI-based enter, exit and move on a non-virtualized list with one line of setup. Because it only watches immediate children, it doesn't fit virtualized lists whose rows are absolutely positioned or recycled.

### Gaps
- Motion One has been folded into the main "motion" package. I did not fetch a primary source confirming that merge or its date.
- react-spring's frameloop (`@react-spring/rafz`) uses requestAnimationFrame. That comes from prior knowledge; the docs page I fetched does not mention rAF or WAAPI. The react-spring "rendering" doc URL returned 404.
- I found no source listing exactly which Motion `animate` options force the JS (rAF) path. The likely triggers are spring physics with velocity, colour values and per-frame `onUpdate`.

## 2. will-change best practices and pitfalls, contain / content-visibility, layer count

### Takeaway
Use `will-change` as a last resort. Toggle it from script just before an animation and remove it afterwards. Don't leave it in stylesheets on many elements: each layer costs GPU memory, and the property creates a stacking context up front. `content-visibility: auto` with `contain-intrinsic-size: auto <n>` is a big rendering win for long non-virtualized message lists.

### Cited Findings
- MDN: "Use the `will-change` property as a last resort … Don't use it to anticipate performance problems." "Overusing the property can cause the page to slow down." It is "good practice to switch `will-change` on and off using script code before and after the change occurs." `will-change: opacity` creates a stacking context up front. — [MDN will-change](https://developer.mozilla.org/en-US/docs/Web/CSS/will-change)
- web.dev: `will-change` forces layer creation. "Because layer creation can cause other performance issues, we don't recommend using it early." Add it only to elements "always about to change". The fallback is `transform: translateZ(0)`. — [web.dev animations guide](https://web.dev/articles/animations-guide)
- Motion: layers use GPU memory, so use them sparingly. 3D transforms and perspective can promote more elements than expected. Layer promotion mainly cuts the repaint cost of things like `borderRadius` animations. — [Motion performance docs](https://motion.dev/docs/performance)
- `content-visibility: auto` lets the browser skip style, layout and paint for off-screen elements, and applies layout, style and paint containment. `contain-intrinsic-size: auto` remembers the last rendered size, which helps infinite scrollers. A demo cut initial rendering from 232ms to 30ms. Forced-layout DOM APIs on skipped subtrees remove the benefit. Supported in Chrome 85, Firefox 125 and Safari 18; Baseline since 15 Sep 2025. — [web.dev content-visibility](https://web.dev/articles/content-visibility)
- To check: the Chrome Performance panel shows Rendering time, and the Rendering tab has an FPS meter and Paint Flashing. — [web.dev animations guide](https://web.dev/articles/animations-guide)

### Inferences
- Chat guidance:
  - Don't put `will-change: transform` on every message bubble.
  - Put it on the drawer, modal and typing-indicator container only while they animate, or let WAAPI and CSS animations promote layers implicitly.
  - Apply `content-visibility: auto` per day-group or message chunk when the list isn't virtualized.
- Safari 18 supports `content-visibility`, so Tauri on macOS 15+ can use it too.

### Gaps
- I found no authoritative numbers on safe layer counts or GPU-memory budgets for Chromium. The Layers panel in DevTools is the practical tool.

## 3. FLIP for list reorders and new messages in virtualized lists (react-window, react-virtuoso, TanStack Virtual)

### Takeaway
FLIP (First, Last, Invert, Play) turns layout changes into transform and opacity animations. Motion's `layout` prop is a built-in FLIP. None of the major virtualizers ship a built-in enter or reorder animation. The safe pattern in a virtualized chat is to track new message IDs and animate only those rows' inner content with transform and opacity, never the positioned row wrapper.

### Cited Findings
- FLIP: record the first and last positions, invert with a transform, then play by removing the transform under a transition. "Animations that can be remapped to transform and opacity changes are the perfect fit." Measurement uses the ~100ms post-interaction window: "There is a window of 100ms after someone interacts with your site where you're able to do work without them noticing." — [Paul Lewis, FLIP your animations](https://aerotwist.com/blog/flip-your-animations/)
- Motion `layout` "performs all layout animations using the CSS `transform` property". It measures the old and new layout and animates translate and scale.
  - Scrollable containers need `layoutScroll`.
  - `AnimatePresence` keeps exiting elements mounted.
  - `LayoutGroup` syncs components that re-render at different times.
  - Border changes trigger layout.
  - `display: inline` elements don't animate.
  - `scrollbar-gutter: stable` avoids unwanted animations when a scrollbar appears.
  - Source: [Motion layout animations](https://motion.dev/docs/react-layout-animations)
- react-window (Stack Overflow report): CSS entry animations replay on every row when items arrive or the list scrolls, because rows are re-created. The suggested fix is to diff item IDs and animate only the added ones. — [SO mirror: animate entry of only new elements in a virtualized list](https://kiwix.lema.org/stackoverflow.com_en_all_2023-11/questions/72334885/animate-entry-of-only-new-elements-in-a-virtualized-list)
- Stream Chat's virtualized message list (built on react-virtuoso) notes that scroll behaviour `"auto"` jumps without animation, for high-traffic channels. — [Stream VirtualizedMessageList docs](https://getstream.io/chat/docs/sdk/react/component-reference/message-list/virtualizedmessagelist/)
- FLIP libraries (react-flip-move, react-flip-toolkit's `flipId`) handle reorders but are not virtualization-aware. — [react-flip-move](https://github.com/nickjs/react-flip-move); [react-flip-toolkit](https://docsearch.algolia.com/mcp/docs/repo/aholachek/react-flip-toolkit)

### Inferences
- Virtualizers absolutely position rows (or use translateY) and recycle DOM nodes. A FLIP layer like Motion `layout` on the row element fights the virtualizer's own positioning and re-measurement. Animate an inner wrapper instead, for example an opacity plus translateY(8px) fade-up on mount, gated by "is this ID new since the last render".
- React `<ViewTransition>` reorders (Q4) capture images of on-screen elements, so they can only animate the rendered window of a virtualized list.

### Gaps
- I found no official react-virtuoso or TanStack Virtual docs on item enter or reorder animations. Searches returned only callbacks such as `itemsRendered` and `rangeChanged`.

## 4. View Transitions API: same-document, React's `<ViewTransition>` status, browser support

### Takeaway
`<ViewTransition>` is **stable in React 19.3**, released 9 Sep 2026. Same-document View Transitions are supported in Chrome/Edge 111+, Safari 18+ and Firefox 144+. Only Transition-wrapped updates animate it (`startTransition`, Suspense, `useDeferredValue`). Its animations are image-based, and it does not respect reduced motion automatically.

### Cited Findings
- React 19.3 blog: "We shared it as an experimental API last year, and in 19.3 it's stable and ready to use." Fragment Refs are also stable. The changelog includes "Fix a `<ViewTransition>` crash in Mobile Safari". — [React 19.3 blog](https://react.dev/blog/2026/09/09/react-19-3)
- "Currently, `<ViewTransition>` only works in the DOM." — [React 19.3 blog](https://react.dev/blog/2026/09/09/react-19-3)
- Triggers: "only updates wrapped in a Transition, `<Suspense>`, or `useDeferredValue` activate ViewTransition". A plain `setState` does not. — [React ViewTransition reference](https://react.dev/reference/react/ViewTransition)
- Enter and exit only activate if the boundary is placed before any DOM nodes. Don't call `document.startViewTransition` yourself, because React will interrupt other view transitions. Animations are image-based, so children don't animate their positions individually. Names must be unique among mounted boundaries. — [React ViewTransition reference](https://react.dev/reference/react/ViewTransition)
- Lists: put a keyed `<ViewTransition key={item.id}>` directly in the `map`, with no wrapper `<div>`, so each item animates its own reorder. Named shared transitions are not recommended for reorders, because they won't trigger when one side is off-screen. — [React ViewTransition reference](https://react.dev/reference/react/ViewTransition)
- Reduced motion: "React doesn't automatically disable animations for this case. We recommend always using the `@media (prefers-reduced-motion)` media query". — [React ViewTransition reference](https://react.dev/reference/react/ViewTransition)
- Support: same-document in Chrome 111, Edge 111, Firefox 144 and Safari 18; cross-document in Chrome 126, Edge 126 and Safari 18.2, with no Firefox support. "The transitions are powered by CSS Animations." — [Chrome docs: View Transitions](https://developer.chrome.com/docs/web-platform/view-transitions)
- Safari 26.5 release notes reportedly removed support for `element-shared`, a view-transition-related value. That claim comes from a search snippet and was not verified in the notes. — [Safari 26.5 release notes](https://developer.apple.com/documentation/safari-release-notes/safari-26_5-release-notes.md)

### Inferences
- View transitions animate `::view-transition-*` pseudo-element snapshots with CSS animations. The default cross-fade and transform morph are compositor-friendly. A "new message" update wrapped in `startTransition` would hold until the transition finishes, though, so for high-frequency real-time inserts plain CSS or WAAPI enter animations are a safer bet.
- Good fits for chat are switching conversations, opening or closing panels, and shared-element hand-off, such as an avatar to a profile drawer.

### Gaps
- The React docs don't state fallback behaviour in browsers without the API. Presumably the update applies without animation; not verified.
- I did not verify which Chromium paths run the view-transition pseudo-element animations on the compositor versus the main thread.

## 5. Scroll-driven animations (`animation-timeline: scroll()/view()`): support and compositor behaviour

### Takeaway
Scroll-driven animations are supported in Chrome/Edge 115+, Safari 26 and Firefox 159 (per the Chrome docs table). Chromium runs them off the main thread when they animate composited properties such as `transform`. They replace JS scroll listeners for scroll-progress effects, but the reduced-motion handling is up to you.

### Cited Findings
- `scroll()` creates an anonymous Scroll Progress Timeline: scroller `nearest`, `root` or `self`; axis `block`, `inline`, `x` or `y`. `view()` tracks an element's position within its scroll container, with an optional inset. The progress-bar example uses `transform: scaleX()` rather than `width` so it can be composited. Chrome 115, Edge 115, Firefox 159 and Safari 26. — [Chrome docs: scroll-driven animations](https://developer.chrome.com/docs/css-ui/scroll-driven-animations)
- JS scroll handlers get scroll events asynchronously because "Modern browsers perform scrolling on a separate process". The CSS version stays smooth under a main-thread stress test; the gains are available from Chrome 116. No benchmark numbers are given. — [Chrome scroll animation performance case study](https://developer.chrome.com/blog/scroll-animation-performance-case-study); [Chrome docs](https://developer.chrome.com/docs/css-ui/scroll-driven-animations)
- Safari 26.0 added scroll-driven animations. A secondary source says Safari 26.4 added threaded (off-main-thread) scroll-driven animations and 26.5 fixed progress and play-state bugs. — [WebKit: Features in Safari 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/); [WebKit guide](https://www.webkit.org/blog/17101/a-guide-to-scroll-driven-animations-with-just-css/); secondary: [buildmvpfast](https://www.buildmvpfast.com/blog/css-scroll-driven-animations-replace-js-2026)

### Inferences
- Chat uses:
  - A header shadow or shrink as the list scrolls: use `scroll()` with transform or opacity, or a pseudo-element's opacity instead of animating `box-shadow`.
  - A "jump to latest" button fade.
  - `view()` reveals for day separators.
- Ship them as progressive enhancement behind `@supports (animation-timeline: scroll())`.

### Gaps
- Firefox 159 support comes only from the Chrome docs support table. I did not cross-check it with MDN or caniuse.
- No primary WebKit source confirmed the "threaded in 26.4" claim.

## 6. prefers-reduced-motion handling

### Takeaway
CSS and WAAPI animations, and React `<ViewTransition>`, need explicit `@media (prefers-reduced-motion: reduce)` handling. AutoAnimate disables itself automatically.

### Cited Findings
- React ViewTransition: React doesn't disable animations for reduced motion; "always using the `@media (prefers-reduced-motion)` media query" is recommended. — [React ViewTransition reference](https://react.dev/reference/react/ViewTransition)
- AutoAnimate "respects a user's `prefers-reduced-motion` setting and will automatic[ally] disable". — [AutoAnimate docs](https://auto-animate.formkit.com/)
- The Chrome scroll-driven animations docs don't cover reduced motion. — [Chrome docs](https://developer.chrome.com/docs/css-ui/scroll-driven-animations)

### Inferences
- Pattern: wrap view-transition pseudo-element animations and scroll-driven animations in `@media (prefers-reduced-motion: no-preference)`. Replace slides with short opacity fades instead of removing feedback entirely; a typing indicator can become a static "…".

### Gaps
- I did not verify Motion's `MotionConfig reducedMotion="user"` / `useReducedMotion` API in a fetched doc; the layout-animation page did not cover it. Check [motion.dev](https://motion.dev/docs) before citing.

## 7. Pitfalls that force main-thread animation or layout thrash

### Takeaway
Animating `width`, `height`, `top`, `left`, `padding` or `border` triggers layout. `box-shadow` and `border-radius` cost paint. CSS-variable-driven transforms and colour animations lose acceleration. JS ticking during React re-renders janks. Swap in transform or opacity, `filter: drop-shadow`, `clip-path: inset(... round ...)`, or FLIP.

### Cited Findings
- Layout-triggering properties (`height`, `border-width`, `padding`, `position`, `top`) can be animated smoothly only if layout is isolated. Re-renders can exceed 100ms. — [Motion performance docs](https://motion.dev/docs/performance)
- Suggested swaps: `boxShadow` → `filter: drop-shadow(...)`; `borderRadius` → `clipPath: inset(0 round 50px)`. — [Motion performance docs](https://motion.dev/docs/performance)
- A CSS variable applied to `transform` is not hardware accelerated. — [Motion performance docs](https://motion.dev/docs/performance)
- Avoid layout- or paint-triggering properties; if you must use one, "you probably won't be able to keep the animation smooth or high-performing." — [web.dev animations guide](https://web.dev/articles/animations-guide)
- Forced-rendering DOM APIs on `content-visibility`-skipped subtrees remove the benefit. — [web.dev content-visibility](https://web.dev/articles/content-visibility)
- FLIP's measurement step should fit in the ~100ms post-input window. Avoid starting one animation's setup while another runs. — [Paul Lewis, FLIP](https://aerotwist.com/blog/flip-your-animations/)
- Motion layout animations: changes via `border` trigger layout. Layout animations are blocked during horizontal window resize. — [Motion layout animations](https://motion.dev/docs/react-layout-animations)

### Inferences
- Typical chat traps:
  - Animating a drawer's `width` or `left`: use `transform: translateX`.
  - Animating textarea or composer `height` on every keystroke while sibling messages reflow.
  - A big `filter: blur()` backdrop behind the modal over a full-screen area. Prefer a pre-blurred static layer or an opacity-only scrim.
  - Calling `getBoundingClientRect()` inside a scroll handler right after writing styles (forced synchronous layout).
  - Updating React state on every animation frame: use refs, `animated` components or WAAPI instead.

### Gaps
- I fetched no primary source on forced synchronous layout (for example a list of what forces layout). Paul Irish's "What forces layout/reflow" gist would be the canonical citation; not fetched.
- I found no primary Chromium source on whether `filter: blur` on large areas runs on the compositor and what it costs.

## 8. Desktop: Electron (Chromium alignment) vs Tauri (WebKit on macOS)

### Takeaway
Electron ships a pinned, current Chromium (Electron 45 = M156, Oct 2026), so every Chromium feature above is available and behaves the same as in Chrome. Tauri uses the OS webview: WebView2 (Chromium) on Windows, WKWebView on macOS tied to the OS version, and webkitgtk on Linux tied to the distro. Safari-version gating applies on macOS: view transitions need Safari 18+, scroll-driven animations Safari 26+, and Linux is unpredictable.

### Cited Findings
- Electron stable releases and Chromium versions: 40 (Jan 2026, M144), 41 (M146), 42 (M148), 43 (M150), 44 (Aug 2026, M152), 45 (20 Oct 2026, M156). 46 is tentatively 5 Jan 2027 with an estimated M160. Releases come about every 8 weeks. — [Electron release schedule](https://releases.electronjs.org/schedule)
- Tauri: Windows uses WebView2, "based on Microsoft Edge and therefore Chromium", which self-updates. macOS: "Tauri uses WebKit on macOS (through WKWebView)", which is "updated with the regular OS updates". Linux uses webkitgtk, whose version depends on the distro. — [Tauri webview versions](https://v2.tauri.app/reference/webview-versions/)
- Safari version gates: same-document view transitions need Safari 18 ([Chrome docs](https://developer.chrome.com/docs/web-platform/view-transitions)); scroll-driven animations need Safari 26 ([WebKit 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)); `content-visibility` needs Safari 18 ([web.dev](https://web.dev/articles/content-visibility)).

### Inferences
- Tauri on macOS:
  - Safari 18 shipped with macOS 15, though Safari updates also reach some older macOS versions. Users on older macOS get no view transitions.
  - Scroll-driven animations need the Safari 26 WebKit.
  - Guard both with `@supports` / `document.startViewTransition` feature detection.
  - WebKit's compositor rules differ from Chromium's. For example, Motion's colour and `clip-path` acceleration notes are Chrome-specific.
- Electron lets you target one Chromium and test compositor behaviour once with Chrome DevTools.

### Gaps
- I did not verify the mapping from macOS versions to WKWebView versions for Safari 18 and 26, or webkitgtk feature support for view transitions and scroll-driven animations, against a primary source.
