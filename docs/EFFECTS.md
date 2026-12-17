# Effects layer (`compositor-gpu/fx`)

Design spec, settled 2026-10-01. `ARCHITECTURE.md` describes the mirror;
this file describes the layer that applies GPU effects to it. The spec is
the target; `ROADMAP.md` tracks what is built.

## Premise

The mirror is the scene: every box, image plane and glyph on the page, in
document space, kept in step with the DOM. The effects layer consumes that
scene — post-processes it, re-shades parts of it, adds geometry around it —
and is otherwise independent of the DOM:

- An effect is never expressed in CSS and never reads computed style. DOM
  elements are *handles* for finding geometry, nothing more.
- Effects are plain JS objects driven by plain numeric parameters, so any
  animation library (gsap, motion, a rAF loop) drives them without an
  adapter. Hover and other interaction come from element events in JS, not
  from `:hover` state.
- An effect must be able to run with no DOM reference at all (cursor and
  click effects, fullscreen post). The mirror is the default geometry and
  texture provider, not a requirement.
- With no WebGPU the compositor is inert and so is `fx`: every call
  succeeds, nothing GPU-side renders, authoring code has no branches.

## Entry point

```ts
import { createCompositor } from 'compositor-gpu'
import { createEffects } from 'compositor-gpu/fx'

const compositor = await createCompositor({ mode: 'overlay' })
const fx = createEffects(compositor)
// fx.pass(...)  fx.material(...)  fx.layer(...)  fx.target(el)  fx.pointer
```

`/fx` is a second entry point of the same package. The core stays
dependency-light and exposes the few extension points the runtime needs
(below); everything author-facing lives in `/fx`. Same repo, harness and
version.

## Primitives

Three primitives, mechanically different on the GPU, sharing one parameter
model and the frame context.

### Pass — post-processing

Reads a rendered texture, writes a texture. One fragment function of
`uv`, the source texture and `Params`.

- **Fullscreen**: runs on the rendered scene, as a ping-pong chain in
  declaration order. "Fullscreen" means the *visible viewport*: the canvas
  scrolls with the document and is up to three viewports tall, so the
  chain is scissored to the visible rect plus the pass's declared
  sampling `radius` (a blur needs neighbours).
- **Region** (`region: Target`): affects only that element's pixels and
  respects stacking. Built on the isolated-group machinery: while the pass
  is active the element's subtree renders to its own texture and the
  composite step runs the pass's shader. Consequence, accepted: the subtree
  blends with its background as one unit while the pass is active.
- Post sees mirrored content only. Chrome lifted above the canvas with
  `zIndex` (see `data-gpu-ignore`) is untouched by construction; to include
  it, mirror it.
- The offscreen path (scene → texture → chain → canvas) engages only while
  at least one Pass is enabled. Otherwise the direct-to-swapchain path
  stays and installing `/fx` costs nothing.

### Material — re-shading mirrored records

Replaces how selected records draw, attached to a `Target`. The author
writes WGSL *functions* against a small contract per record kind; the pass
assembles the program around them so anti-aliasing, clipping, premultiplied
blending, stacking and the storage-buffer plumbing stay correct:

- a vertex hook returning a displaced position in the record's local
  space (optionally extra varyings);
- a fragment hook returning premultiplied colour given coverage (Slug
  coverage for glyphs, SDF distance for boxes), base colour, `uv`, a
  `sample(uv)` function for images, time and `Params`.

`raw: true` supplies a complete vertex+fragment program against the same
bind groups for the cases the contract can't express. Images accept
`subdivisions` so a plane can bend without a mesh API.

Mechanics: one pipeline per Material; draw batches are additionally cut by
material id so `draw(first, count)` runs the right pipeline per range. The
record's instance data is untouched, so disabling a Material is free.

A Material that displaces geometry uncovers the real DOM in overlay mode.
While such a Material is active, the runtime hides that Target's DOM paint
(`HIDDEN_ATTR`, as replace mode does per element), so the page can stay in
overlay mode and only effected elements hand their pixels to the GPU.
Hit-testing stays on the DOM at its layout position.

Per-letter staggers through the glyph contract are deferred; the first
contract exposes coverage, uv, local position and base colour only.

### Layer — free geometry

Geometry with no DOM counterpart: cursor trails, click ripples, particles
seeded from glyph positions, decoration. A Layer is instanced quads:

```ts
fx.layer({
  count, stride,              // author-owned Float32Array, N × stride
  data: new Float32Array(...),
  space: 'doc' | 'viewport',
  place: 'above' | 'below' | { after: target },
  vertex, fragment, params
})
```

The vertex hook positions a quad from the instance's floats; the fragment
hook shades it (SDF, sprite, or a glyph via Slug when it references a glyph
id). The author updates the array (directly or by tween) and marks it
dirty; the runtime uploads the used prefix. A `simulate` compute hook
keeps particle state on the GPU (built in M3b).

### Item layers and Follow — geometry from an element's frame

Two helpers over Layers (contract: src/fx/README.md "Item layers and
Follow"). `fx.layer({ item })` describes each instance with a TypeGPU
struct: the stride, the packing (`set(i, { corners, color })`) and a
WGSL loader (`quadLoader(item)`) come from it, and a struct with
`corners` draws solid quads with default hooks. With `follow: el` and
`build(frame, layer)` the layer rebuilds itself from the element's
frame (`fx.quads` is the same with `QuadItem`). `fx.follow(el, cb)` calls back with the
element's frame whenever it changes, before layers upload: its box,
affine and, with `depth`, its 3D linear chain, so `project(x, y, z)`
places points off the element's plane (orthographic). The chain is read
by the reader for the elements asked about (`graph.depth`,
`SceneReader.depth`, `ElNode.depth`, `Target.depth`;
`dom/transform3d.ts`), not for every element: the mirror itself stays 2D.

### Params

Every primitive declares a schema and exposes a plain object:

```ts
params: {
  strength: { type: 'f32', default: 0, min: 0, max: 1 },
  tint:     { type: 'color', default: '#ffffff' },   // exposed as [r,g,b,a]
  center:   { type: 'vec2',  default: [0.5, 0.5] }
}
gsap.to(effect.params, { strength: 1, duration: 0.6 })
```

Colours and vectors are arrays of floats so component-wise tweens work.
The object is a `Proxy`: a write marks the effect dirty and requests a
frame. The schema generates the WGSL `struct Params` so names line up, and
is enough for a debug panel later.

Frame loop rule: a frame is requested on any param write, on any Layer
data dirty-mark, and continuously while any effect declares
`continuous: true` (followers, simulations, time-based motion). Otherwise
the loop idles as it does today.

Time: `time` is the global page clock; `elapsed` is per effect, reset when
the effect is enabled. Both come from the frame, so a tween's `timeScale`
affects params, not time.

## Targets — reaching the mirror's geometry

```ts
const t = fx.target(img)       // one element
const ts = fx.targets('section img')
t.rect / t.local / t.xform / t.space / t.radius   // live, re-resolved after each read
t.image                        // texture or atlas region, for image elements
t.glyphs                       // { count, rects: Float32Array, ids, text }
```

Identity is the DOM element, which is what authoring code and animation
libraries already select. The scene is rebuilt on reads and record ids
change; a Target re-resolves its records after every read. Glyphs carry a
stable index within their element so a tween can address "glyph 7 of this
heading" across re-reads. A Target is one element and its own records;
grouping is a Layer or Pass concern. Querying scene records directly stays
internal.

## Pointer

Provided by the runtime, not each author, as a uniform available to every
shader and as JS state:

- raw position (page and viewport), velocity, down state;
- an eased follower (position + velocity) with the ease factor as a param;
- a ring buffer of recent clicks `(x, y, t)` so a ripple needs no event
  code.

## Modes

Post and Layers work in overlay and replace mode. Displacing Materials
hide their Target's DOM paint (above). Hit-testing is always the DOM's.

## Authoring surface

Shader hooks are WGSL template strings against the documented contract, or
TypeGPU functions (`tgpu.fn`) with the same signatures — TypeGPU is a
first-class path, not a requirement. `reportShaderErrors` surfaces compile
errors under the effect's name at creation.

`/fx/presets` ships worked examples, not a catalogue: `blur`, `displace`
(noise- or texture-driven), `clickRipple` (Layer fed by the click buffer),
`cursorGlow` (Layer on the eased pointer), `ripple` (image Material). An
agent-facing instructions file accompanies them.

## Core extension points

The architectural change to the core is small and explicit; `/fx` uses
only these:

1. a render-graph hook to insert the offscreen scene target and run the
   Pass chain before the canvas composite;
2. a per-record `material` id the batch builder cuts on and the passes
   dispatch on;
3. registration of extra passes (Layers) with a paint-order position;
4. the frame context (time, pointer block, viewport/canvas region) and
   `Shared` (device, format, frame layout) exported for pipelines.

## Testing

- Invariants on the existing harness sections: with `/fx` installed and no
  effect enabled, output is pixel-identical to the plain mirror; enabling
  then disabling an effect returns to identical (no leaked state, offscreen
  path torn down).
- `playground/fx.html`, one section per preset, time/elapsed/pointer driven
  from fixed values by the harness, gated against local goldens.
- Perf: frame encode with a fullscreen blur Pass active at the viewport
  scissor, next to the idle number.

## Milestones

- **M1 — runtime spine + post.** Extension points 1 and 4; `/fx` entry and
  inert path; Params; pointer; fullscreen Pass (strings and `tgpu.fn`);
  presets `blur`, `displace`; `fx.html`, invariants, perf number.
- **M2 — geometry.** Target (with glyph arrays); Layer; presets
  `clickRipple`, `cursorGlow`; region Pass on isolated groups; extension
  point 3.
- **M3 — materials.** Material contract for glyph/image/box; extension
  point 2; per-Target DOM hiding; `ripple`; `subdivisions`; Layer compute
  hook.
- **M4 — authoring** (settled 2026-10-08, see Authoring below).
  `fx.motion`; composition of transforms and motions per element; a
  `schema` on every params object; one counted runtime per compositor
  (`release()`); no DOM fallback; GSAP and Motion recipes.
- **M5 — morph** (planned 2026-10-26, see Morph below). `fx.morph`
  between DOM states with keyed pairs; segment outline morphs for text;
  a path pass for SVG and segments; the `shockwave` post preset; lazy
  loading; runtime JFA distance fields; an optional bake CLI.

## Authoring (M4)

How a page assigns, triggers, combines and tunes effects. Settled with
Ben on 2026-10-08 after the `/duo` proof of concept, where a reveal took
data attributes, a lookup inside one component and a hand-kept dials
config.

- **Home.** The library, React-free. Pages assign effects with hooks
  (`useReveal(ref, opts)`, `useScrub(ref, opts)`), which live in the
  site: the library has no React entry.
- **One primitive for element motion.** `fx.motion(el, { from, to,
  ease, progress })`: an element's layer transform interpolated from
  `from` to `to` (default: at rest) by `progress`. A reveal is a motion
  played 0 -> 1; a scroll-linked scale is a motion scrubbed by scroll.
  `play()`/`reverse()` run the config's tween (`Timing`) for manual use.
- **Timing belongs to motion libraries.** GSAP and Motion are assumed
  alongside the compositor and set `progress` (or any params object).
  The library ships recipes for them (`src/fx/README.md`), not
  integration code or dependencies. Trigger modes the recipes cover:
  play once on enter, replay each entry, scrub by scroll, manual.
- **Composition.** One layer transform per element, shared by every
  transform and motion on it: x, y and rotate add, scaleX, scaleY and
  opacity multiply, the origin is the first enabled one's. Nested
  elements get nested layers. Effects don't need to know about each
  other.
- **Progressive enhancement.** No DOM fallback anywhere (the M3
  `fx.transform` `fallback: 'dom'` is removed). Without WebGPU the
  runtime is inert: calls work, nothing renders, the page is its plain
  self.
- **Tuning.** Every params object carries its schema (`schema`: names,
  types, defaults, ranges; motions list `from.*`, `to.*` and `ease`). A
  dev-only helper in the site builds DialKit panels from the effects it
  registers, so no separate config is kept in sync by hand.
- **Reduced motion.** `fx.reducedMotion` follows `prefers-reduced-motion`
  (with `setReducedMotion` to override): the effects clock holds and
  `motion.play()` jumps to its end. Timing the page drives (GSAP,
  Motion) is the page's to gate (`src/fx/README.md`, Reduced motion).
- **One runtime per compositor.** `createEffects(compositor)` returns
  the same runtime to every caller and counts them; `release()` drops
  one, the last destroys it. (`/duo`'s `fxRuntime.js` did this by hand.)

## Morph (M5, planned)

Settled with Ben on 2026-10-26 from two reference recordings (glyph
segments that re-form as the next string under a ring-shaped bulge;
layout and page morphs; stroked polygons morphing across vertex counts)
and a spike (`playground/spike_morph.*`,
`docs/rd/experiments/2026-10-26-segment-morph.md`). Numbered decisions
are the planning questions (Q1-Q22); where the spike changed one, the
change is noted.

- **States (Q1).** A morph runs between two DOM states the browser laid
  out: a route swap, a class toggle, a text change. No layout is
  computed here. Asset-to-asset morphs (a string into a string, an SVG
  path into a path) are content inside a paired element.
- **Pairing (Q3).** `data-gpu-morph="key"`, unique per state, read during
  the reader's walk. Unkeyed content stays in the held viewport snapshot
  (as `fx.transition`), drawn with the keyed elements left out.
- **Trigger and timing (Q4).** `fx.morph(opts)` returns a handle:
  `capture()` (copy the keyed records, take the snapshot if unkeyed
  content will change) -> the page swaps the DOM -> `settled()` (the
  incoming mirror complete) -> the page tweens `progress` (GSAP, Motion)
  or calls `play({ duration, ease })` -> `end()`. Nothing morphs without a call.
- **Ghosts (Q2, Q17).** `capture()` copies each keyed element's records
  (boxes, glyph runs, image regions) as plain data, frozen in viewport
  space, and pins what they reference: Slug bands are exempt from the
  LRU and atlas entries from eviction until `end()`. A pair whose
  incoming end lies more than a viewport outside the canvas region at
  `settled()` is split into an exit and an entry.
- **Granularity (Q5).** A pair interpolates per record: rect, xform,
  radii, colours, border widths, shadows. Images move and cross-fade
  when `currentSrc` differs. Descendants pair in `walkRecords` order when
  both subtrees have the same shape, otherwise fade out and in inside
  the interpolated box. Nested keys pair independently.
- **Text changes (Q6, changed by the spike).** Graphemes kept in order
  (an LCS diff) move to their new positions. Changed glyphs are cut into
  segments that morph into the new string's segments: each glyph is cut
  into compact segments across its strokes (centroids of its ink;
  straight cuts between them), a string gets a set number shared by ink
  area, the two strings' segments are paired by least total travel
  (Hungarian), and each pair's outlines, resampled to M points with the
  start aligned, are interpolated point to point while the pair travels
  along an arc and turns between the segments' principal axes. At
  progress 0 and 1 each segment draws its glyph's own chunk through
  Slug, so the rest states are the mirrored text exactly. The spike's
  first idea, shards that fly out and in (Q7: shared Voronoi shard
  meshes), read as a cross-fade and is dropped; so is the material
  `mesh`.
- **Segment outlines.** Cut from the font outline (opentype.js at
  runtime, or the bake CLI's contour data), not from a raster as the
  spike did. A hole wholly inside one segment is dropped while it flies.
- **Path pass (Q8).** A core layer for opt-in SVGs (keyed or baked) and
  for segment outlines: shapes as segments in a storage buffer, filled
  by brute-force nonzero winding (no bands, so the outline can change
  every frame) with anti-aliasing from the exact edge distance, stroked
  by analytic distance. An SVG morph resamples both paths to one count
  and picks the start and direction that move the points least. Points
  are read edge by edge, never gathered into per-fragment arrays (the
  spike's first cut spilled and cost about 5 ms). Other inline SVGs stay
  rasterised.
- **Choreography (Q10).** A pure WGSL hook `pose(piece, t)` (offset,
  rotation, scale, opacity) with presets; the engine evaluates it per
  frame, so the pose is a function of progress, not simulated state.
- **Shader-driven text animation (Q11).** In-place text animation uses
  the same segments and `pose`: an assemble or scatter reveal is a morph
  from or to nothing. Materials keep `subdivisions` for bending.
- **Post (Q9, changed by the spike).** The reference's blur and fringe
  are a frame-wide effect, separate from the morph: preset `shockwave`, a
  fullscreen pass on its own clock, started with each morph. A bulge at
  the text's centre becomes a ring that expands at `speed` px/s and
  fades (`decay`, `life`), magnifying what it passes (`bulge`, `width`)
  with a zoom blur (`zoom`), a radial split (`split`) and a fixed-width
  red/blue fringe (`fringe`). Pixels off the ring copy through; taps
  scale with the ring's strength. Per-piece analytic blur is dropped; a
  global velocity buffer stays on the ROADMAP.
- **Reduced motion (Q19).** Pairs and segments cross-fade in place
  (opacity only, no pose); `play()` runs a 150 ms fade; `shockwave` is off.
- **Packaging (Q18).** `fx.morph` and `shockwave` live in `/fx`, loaded on
  first use. Core gains generic seams only: ghost records (one or two
  `RenderGraph` members, per ADR 0001), pins in Slug and the atlas, the
  path pass, JFA.
- **Lazy loading (Q12, Q13).** opentype.js, the morph engine, the path
  pass and presets load as dynamic chunks on first use; each core pass
  builds its pipeline with `createRenderPipelineAsync` when its first
  record appears; fonts are fetched and parsed per face on first use.
  Worker parsing and range-split baked fonts wait for the framework
  extraction.
- **Distance fields (Q16).** A runtime jump-flood pass builds a distance
  field from any target's rendered coverage on demand (`sdf` binding for
  passes, materials and layers). The bake CLI also bakes SDFs of svg
  files (`fx.sdf(el, { mask })`, placed over an element's content box).
- **Bake CLI (Q13-Q15).** `compositor-gpu bake` (a node bin, dev-only
  dependencies) writes a manifest and binary files; pages opt in with
  `assets: '/gpu/manifest.json'` and fall back to the runtime path for
  anything missing. Fonts: one file per (family, weight, style) instance
  listed, variable fonts instanced at bake time, full cmap within the
  face's unicode-range, with contour data for segment cutting; the CLI
  warns that some font licences forbid conversion. SVGs: files, so
  `<img data-gpu-vector>` draws them as path records and they morph
  (inline svgs aren't baked: their parse is under a millisecond and a
  hash lookup costs about as much). Images:
  effect inputs only (displacement and normal maps, noise, masks, LUTs),
  read by name (`fx.texture`, `textures` on passes, layers and
  materials) from mipmapped files (RGBA8, filtered and deflated; KTX2
  for big ones later); page images keep the runtime path, since a
  baked copy would be a second download. A Vite plugin wrapping the CLI
  comes later.
- **Budget (Q20).** M1 Pro, headed, dpr 2, 120 Hz: 0 dropped frames over
  20 morphs; gpu total p95 at most 1.5 ms above the same page with the
  loop running and nothing drawn (text morphs; layout morphs, which
  redraw the moving page and run a full-screen pass each frame: at most
  7.5 ms in all, amended 2026-10-28); `capture()` p95 at most 12 ms;
  compositor CPU p95 at most 2 ms per morph frame. The spike measured
  +0.07-0.20 ms (morph, 8-32 segments per string, 6 strings) and
  +0.46-0.66 ms (with the wave pass) at p95. An active extra layer turns scene
  reuse off, so the running loop itself costs about 1.9 ms p50 at dpr 2.
- **Order.** M5a lazy loading; M5b path pass (SVG fill and stroke,
  segment outlines); M5c `shockwave` (built 2026-10-26: `play(at)` from an element, a
  page point or the viewport's middle; age is `fx.elapsed`); M5d morph engine (ghosts, pairing, text
  segments, pose presets, reduced motion); M5e JFA; M5f bake CLI.

Built so far (M5d-1, 2026-10-26, checked on the M1 Pro), and where it differs from the above:

- The engine is a preset, `morph(fx, el, opts)` (as `shockwave`), not
  `fx.morph(opts)`, and the first slice morphs one element's text in
  place; keyed layout and route pairs come with M5d-2.
- Ghosts are hybrid: text ghosts are copies of the element's Slug
  instances with their bands pinned (`Effects.glyphGhost`, through the
  graph's `glyphGhost`), drawn by an fx layer placed after the element
  while a hold material hides the live glyphs. Boxes and images will use
  the held snapshot, live elements layer transforms (M5d-2).
- Keyed layout morphs (M5d-2) are a second preset, `layoutMorph(fx,
  opts)`, built on `fx.transition` rather than ghost records: the old
  element is cut from the held snapshot (a rounded rect for a box; for
  an element that paints no box, its text keyed out by its colour over
  the background just outside it), the live element is moved by a layer
  transform from its new box to the box between, and both cross-fade.
  Per-record interpolation (colours, borders, shadows) and structural
  descendant pairing are dropped: keyed descendants pair by key on
  their own, nested ones relative to their parent's transform, and
  unkeyed content cross-fades with its box. Text moves by its content
  box (grown for overhangs), so a block heading scales with its size.
- Svg shape morphs (M5d-3) run inside `layoutMorph` rather than the
  path pass: a keyed vector svg's shapes, resampled and aligned in JS
  (`fx/path_shapes.ts`, from `Effects.pathShapes`), are filled and
  stroked by the transition pass from a uniform table (params `count`
  arrays), the live svg hidden in flight by its layer transform. Shapes
  pair by paint order; the path pass itself is unchanged.
- Text that changes inside a layout pair morphs through the in-place
  text morph (`morph`), pooled and pointed at the old and new elements;
  its layer leaves the page and draws for the transition only
  (`Transition.addLayer`, `overlay(uv)`), so the pass composites the
  text whole over its blend of the pages instead of fading it with them.
- Assemble and scatter (Q11) are `Morph.assemble()` / `Morph.scatter()`
  on the in-place text morph, not presets of a WGSL `pose` hook: the
  captured text paired with itself, each segment's start (or end) moved
  to a random point and turned, fading. A free `pose` hook is not built.
- Distance fields (M5e) are built from the element's isolated group (its
  rendered alpha) by jump flooding on the GPU, only on frames where the
  element's content key changes; passes and layers read them (materials
  not yet). Layers gained `place: { before: el }` so a glow can sit under
  its element.
- Baked fonts (M5f) carry Slug band lists and f32 outlines (not
  instanced font files), so the runtime needs neither opentype.js nor
  band building; they're matched per weight and exact optical size,
  falling back to parsing the source otherwise. Fonts come first; svgs,
  images and masks follow.
- Endpoint exactness comes from drawing every glyph at rest the way the
  text pass does, op for op (quad = ink box plus one device pixel, em
  interpolated per vertex, `fwidth(em)` for the pixel scale, colour from
  the glyph). Recovering uv per pixel from the layer point differed by up
  to 16 levels along every edge; flipping y after interpolation, or
  reading constants back from interpolated varyings, left 1-level
  differences on a few pixels.

## Deviations (M1 implementation)

Where the built M1 differs from the text above. `src/fx/README.md` is the
contract as built.

- **Core surface.** The extension points are one public field,
  `Compositor.graph: RenderGraph | null` (`src/gpu/graph.ts`):
  `setPostChain(chain)`, `addHook({ beforeFrame, keepAlive })`,
  `requestFrame()`, `shared`. The chain has two calls: `encode(frame)`
  records every stage but the last into its own ping-pong targets, and
  `composite(rp, frame)` draws the last stage into the canvas pass, after
  the core has copied the scene texture through and set the scissor. The
  core, not `/fx`, owns the copy-through.
- **Scissor.** The chain writes the visible viewport grown by the max
  radius, not just the viewport, so that margin holds effect output too
  (it shows for a frame when the page scrolls before the next render).
- **Multi-stage passes.** `fragment` may be an array; each entry is a stage
  run on the previous one's output, sharing the pass's Params. The `blur`
  preset's two axes are one Pass this way. `radius` may be a function of
  the params.
- **Pointer is `/fx`'s.** The core doesn't track the pointer:
  `FrameContext.pointer` is null unless `/fx` is installed, which fills it
  from a frame hook. The follower advances on compositor frames only;
  pointer events request frames, and the follower keeps the loop alive,
  only while some pass is enabled, so an installed `/fx` with nothing
  enabled never wakes the loop.
- **Wake on param writes** happens only for enabled passes (a disabled
  pass has nothing to show; its dirty block uploads when it next runs).
- **Units.** `Effect.time`/`elapsed` are seconds (`Frame.time` stays ms).
  Click `t` is `performance.now() / 1000`, the same clock. `min`/`max`
  in a Params schema are metadata; writes are not clamped.
- **TypeGPU.** WGSL-bodied `tgpu.fn` fragments work (resolved with
  `tgpu.resolve`, body pasted as written, so it can call `sample` and read
  `params`). JS-bodied (`'use gpu'`) ones need `unplugin-typegpu` in the
  author's build and still can't reach `sample`/`params`/`pointer`, which
  are WGSL declarations rather than TypeGPU values. Open for M2.
- **Types.** `vite-plugin-dts`'s `rollupTypes` emits per-file `.d.ts`
  (it already did before `/fx`: `@microsoft/api-extractor` isn't
  installed), so `exports['./fx'].types` is `dist/fx/index.d.ts`.

## Deviations (M2 implementation)

Built 2026-10-05. Decisions taken with Ben: `place: 'below'` means over
the page background (not under everything), `displace` gets both pointer
warps behind a `mode` param, and JS-bodied TypeGPU externals wait for M3.

- **Core surface.** `RenderGraph` gained `addLayer(layer)` (extension
  point 3), `replace()`, `isolate(el, handler | null)`, `nodeOf(el)` and
  `version`. Layers are placed by anchors the scene resolves whenever it
  builds batches (`Scene.anchors`, `buildBatches(..., anchors)`); an anchor
  becomes an `extra` entry in `scene.batches`, a hard cut like a group
  boundary, and the renderer calls the layer's `draw` there into whatever
  target is current.
- **Places.** `'above'`: after every record, outside all groups (under
  post). `'below'`: after the own records (the backgrounds) of the
  mirrored root, `<html>` and `<body>`. `{ after: target }`: after the
  element's subtree; groups the element itself opened close first,
  enclosing groups stay open, so the layer is drawn into an enclosing
  opacity group's texture and is clipped to that group's bounds. A target
  with no records in the mirror draws nothing.
- **Layer contract.** `fn vertex(i : u32, corner : vec2f) -> Quad` and
  `fn fragment(q : Quad, i : u32) -> vec4f`; `Quad` is `pos` (CSS px in
  the layer's space), `uv`, `color`, `extra`, all interpolated. Data is
  read with `data(i, k)` / `data2` / `data4`; the uniform is `LayerFx`
  (time, elapsed, dpr, count, real scroll, viewport in CSS px), not
  `Effect`. Added an `update(layer, time, ctx)` hook run every frame while
  enabled (how `clickRipple` keeps the loop alive only while a ripple
  runs). Not built yet: glyph quads drawn through Slug, the `simulate`
  compute hook (both built in M3b).
- **Targets** resolve lazily against `graph.version`. `glyphs` holds only
  glyphs in the target's space (a fixed descendant's glyphs are left out).
  `image` (texture/atlas region) moves to M3, where Materials consume it.
- **Region pass** is `fx.pass({ ..., region: target })`. While enabled
  the element is isolated: the reader treats it as a stacking context
  (like `isolation: isolate`; for an element that wasn't one, positioned
  descendants that would have interleaved with outside content now paint
  inside it) and its group texture is grown by the pass radius. Toggling
  `enabled` re-isolates, which schedules a full read. `uv` spans the
  element's border-box AABB; the last stage is blended premultiplied-over
  onto the parent target, times the element's own opacity. One region
  pass per element (a second replaces the first's isolation). `Effect`
  grew to 96 bytes (`page_scroll`, `alpha`), and `viewport_to_uv` goes
  through `page_scroll` so it is right in a region too.
- **Copy-through.** With a fullscreen pass the scene is copied only
  around the scissored rect (up to four bands), not under it.
- **`displace` `mode`**: 0 lens (as before), 1 radial push (a
  constant-strength outward shove that folds through the centre). Its
  pointer maths now goes through `viewport_to_uv`, so it works as a
  region pass.

## Deviations (M3, materials part)

Built 2026-10-05. M3 is split: this part is the Material contract for
boxes, images and glyphs, the batch cut, per-target DOM hiding,
`subdivisions` and `ripple`. The rest of M3 is under "Deviations (M3b)".

- **Contract.** `fx.material({ target, kinds?, vertex?, fragment?,
  params?, subdivisions?, hideSource?, update? })`. Hooks:
  `fn vertex(local, size, uv, record) -> vec2f` returns the displaced
  local position; `fn fragment(m : MatIn) -> vec4f` returns premultiplied
  colour. `MatIn` = `color` (what the record paints there, premultiplied,
  coverage included), `local`, `size`, `uv`, `page`, `coverage`, `dist`
  (rounded-box SDF for boxes and images, 0 for glyphs), `record`, `kind`.
  Instead of separate base colour + coverage inputs, the hook gets the
  record's finished colour and its coverage: boxes paint borders,
  gradients and shadows, so "base colour" has no single value. Images get
  `mat_sample(delta)` (the source `delta` CSS px away, premultiplied,
  unclipped); for boxes and glyphs it returns zero. Hooks see undisplaced
  coordinates in the element's box (a shadow's padding and a glyph's
  line-box offset are taken out), so a vertex hook warps the content with
  the quad.
- **Passes.** Each record pass builds its shader around `mat_vertex` /
  `mat_fragment` (`gpu/material.ts`): the default variant uses identity
  hooks and a `fs` that returns the old result unchanged (pixel-identical,
  0.00 on every visual shot); a material variant adds bind group 2
  (`MaterialFx` time/elapsed/dpr/scroll/viewport, Params, Pointer). The
  pipeline is compiled asynchronously on first use; records draw with the
  default pipeline until it is ready, and keep doing so if it fails (an
  invalid pipeline would void the frame's command buffer).
- **Batching.** Records carry `material?`; `Scene.assign` tags the active
  materials' target subtrees before every batch build (registration order:
  the later material wins where two overlap, e.g. `ripple` and a bend on
  the same image). A batch never mixes materials.
- **Glyphs**: Slug glyphs and their hard text shadows take the material;
  fallback-atlas glyphs (emoji, missing code points) keep drawing plainly.
- **`subdivisions`** applies to every kind, not only images: each quad is
  drawn as n × n cells (6n² vertices).
- **DOM hiding** (`hideSource`, default on when `vertex` is given): the
  target gets `opacity: 0` + `HIDDEN_ATTR` like replace mode, tracked
  separately so replace mode on/off, `stop()`/`start()` and destroy leave
  it in the right state.
- **`ripple`** is `ripple(fx, target, opts)`: fragment-only, image kind,
  rings from `pointer.clicks`, `continuous` only while the newest one runs.
- **`continuous` default** (added after Ben noticed the wave material
  froze without pointer input): true when a WGSL hook reads `fx.time` or
  `fx.elapsed`, false otherwise; an explicit value wins.

## Deviations (M3b)

Built 2026-10-05: the Layer compute hook, Layers drawing a Target's
glyphs and sampling its image, `raw` materials, TypeGPU externals.

- **`simulate`.** `fx.layer({ simulate })`: `fn simulate(i : u32)`, run
  for every instance in a compute pass each frame while the layer is
  enabled, before it draws. The data buffer is `read_write` there
  (`set_data*`) and read-only in the draw. The dispatch is its own
  command buffer, submitted from the layer's `frame()` (the runtime's
  `beforeFrame` hook), not recorded into the frame's encoder: queue
  order puts it after this frame's uploads (the pointer is written
  before the layers' frames) and before the render. With `simulate`,
  `data` seeds the GPU state: `markDirty(first, n)` overwrites only the
  marked instances (ranges are kept apart, not merged into one span),
  a grow copies the old buffer over, and the state survives disabling.
  `LayerFx` grew to 80 bytes: `dt` (s since the previous frame, clamped
  to 1/15; pinned by `__override({ dt })`), `steps`, and the runtime
  fields for `image`/`glyphs`. `Layer.steps` counts dispatches since
  enabled. Rows of 65535 workgroups, so counts past 4.19M dispatch 2D.
- **`Target.image`** is `{ width, height } | null` (texel size), not a
  texture: the GPU side stays internal. A Layer samples it with
  `image: target` (`image(uv)` / `image_level(uv, lod)`, premultiplied).
  The core gained `ImagePass.regionOf(record)` and `graph.imageOf(el)`:
  the element's own image record's view (atlas or own texture) and its
  inset UV rect as of the last upload. Layers resolve it at draw time
  (after the uploads of that frame) and rebuild their bind group when
  the view changes, so an atlas grow is followed. Materials already had
  `mat_sample`; Passes don't take `image` yet.
- **Glyphs in Layers.** Not "a quad that references a glyph id": a
  Layer with `glyphs: target` gets that target's mirrored glyphs (same
  order as `target.glyphs`) through the Slug instance buffer itself
  (`SlugText.glyphTable()`: instance, band and curve buffers and each
  run's first instance) plus a per-draw index buffer from target glyph
  k to instance. Helpers `glyph_point/size/color/clip/coverage(k, ...)`;
  the coverage code is Slug's (`SLUG_COVERAGE_WGSL`, shared with the
  text pass, whose output is unchanged). Points convert from the glyph's
  space to the layer's. Fallback-atlas glyphs (emoji) have no Slug
  instance and draw nothing; the clip isn't applied (`glyph_clip`).
- **`raw`** is per kind, `raw: { box?, image?, glyph? }`, not `raw:
  true`: each kind's `VOut` differs. The program is compiled after the
  pass's material-variant module with its entry points renamed to
  `default_vs` / `default_fs` (IO attributes stripped), so a raw
  program can wrap the default. The pass internals it sees are not a
  stable contract. `kinds` defaults to the keys of `raw`; `hideSource`
  defaults on.
- **TypeGPU.** `gpu` exports raw-code snippets and WGSL-bodied
  `tgpu.fn` stand-ins for the module declarations (`fx`, `params` per
  schema via `gpu.params(schema)`, `pointer`, `sample`, `data`,
  `set_data`, `image`, `glyph_*`, `mat_sample`), grouped by the shader
  kind they exist in; `MatIn` and `Quad` are `d.struct`s for hook
  signatures. Every Layer and Material hook (not only Pass fragments)
  accepts a tgpu.fn; one primitive's are resolved in a single
  `tgpu.resolve` with `names: 'random'` (deterministic suffixes, so
  author names can't clash with the module's). JS-bodied functions still
  need `unplugin-typegpu` in the author's build; the playground's dev
  server now runs it (dev dependency `unplugin-typegpu@0.12.3`, matching
  `typegpu` 0.12.5). `continuous` defaults from the resolved WGSL for
  layer and material hooks.

## Deviations (M3c, follow-ons)

Built 2026-10-06.

- **Pass `image`.** `fx.pass({ image: target })` gives every stage
  `image(uv)` / `image_level(uv, lod)` / `image_size()` through bind
  group 3 (texture, sampler, an `FxImage` uniform with the texel rect),
  resolved with `graph.imageOf` when the stage draws. Fullscreen and
  region passes alike; passes without `image` keep the three-group
  layout.
- **Per-letter staggers.** Not a separate glyph contract: `mat_index(
  record)` in both hooks returns a glyph's index in the material's
  target, written into the Slug instance (`gref.z`) from
  `GlyphRun.glyphBase`, which material tagging sets (DOM order over the
  target's subtree) and which re-uploads the text when it moves.
  `MaterialFx._pad` became `glyphs` (how many glyphs the tagging
  numbered, `MaterialEntry.glyphs`). Overlapping glyph materials: the
  later one's numbering wins, as it wins the runs. Boxes and images
  return the instance index.

## Deviations (post-M3: transforms, presets, `hold`)

Built 2026-10-06 to 2026-10-08, after the M3 milestones; not in the
original spec.

- **Layer transforms.** `fx.transform(el, { x, y, scale(X/Y), rotate,
  opacity, originX/Y })` (`graph.transform`) composites an element's
  subtree through a per-frame affine with no DOM writes and no re-reads.
  The element is isolated like a region pass (one group, a stacking
  context); at identity and opacity 1 it draws in place, pixel-identical.
  Under a transform the group renders only the part that can land in its
  parent, enclosing groups grow to where transformed descendants land,
  and the result is scissored to the ancestors' clip AABB and, since
  2026-10-09, masked by the innermost rounded or rotated one's exact
  shape (the mirror's clip shapes; see CLAUDE.md). The texture renders at the
  transform's axis scales (1/16..4 × the parent's resolution) and, when
  not rotated, its quad snaps to the parent's pixel grid, so text stays
  crisp scaled down or up (mipmaps were tried first and measured blurrier
  than this against Chrome's own scaled rendering). M4 made it one
  contribution among several per element (see Authoring) and removed its
  DOM fallback.
- **`progressiveBlur`.** A preset Pass (fullscreen or region): a
  separable Gaussian whose radius grows toward weighted edges (`edges`,
  per side), with ramp widths (`width`, uv fractions), `corners`
  blending the union of the x and y ramps toward their product, and
  `curve` shaping the amount. Each axis uses the radius at the pixel it
  writes (the usual variable-blur approximation).
- **`dissolve`.** A preset Material over the target's boxes, images and
  glyphs: each pixel shows once `progress` passes a threshold from value
  noise (feature size `scale`, fixed to the page) mixed with a sweep
  along `direction`; `softness` is the fade width, `edge` a rim in
  `edgeColor`. Progress 0 hides the target, 1 shows it as usual (exact).
  Hides the target's DOM paint while enabled.
- **Material `hold`.** Material pipelines compile asynchronously and
  normally fall back to the default pipeline until ready; with `hold`
  the material's records are not drawn at all until then, so a reveal
  can't flash its finished state. Known gap: fallback-atlas glyphs (emoji)
  in the target are held too.

## Deviations (trails)

Built 2026-10-10 for phobon.io; not in the original spec.

- **`fx.trail()`.** A viewport-space field of the pointer's recent motion
  (one `vec4f` per `cell` CSS px: direction × amount, amount, presence)
  in a storage buffer, faded and deposited by a compute pass in the
  runtime's `beforeFrame`, before any layer, material or pass reads it.
  Deposits run along the segment the pointer moved this frame. Ported
  from fragments.supply's `useGridTrailTexture`, which does the same on
  the CPU into an N×N DataTexture re-uploaded every frame (square cells
  stretched to the canvas, a 1/distance falloff at the current point
  only); here cells are square in CSS px and the falloff is smooth.
- **A shared resource binding.** Passes (group 2, bindings 3 and 4),
  materials (group 2, 3 and 4) and layers (group 1, 10 and 11; simulate
  group 0, 4 and 5) take `trail` and read it through `trail_at` and
  friends. Bind groups are rebuilt when the field's buffer is replaced
  (it grows by doubling on a viewport resize). This is the first input
  shared between effects other than the pointer uniform; a general
  "shared texture/buffer" binding was not built.
- Not built: a page-space mode (a field that scrolls with the
  document), and click impulses (use `stroke()`).

## Deviations (API review, 2026-12)

docs/fx_api_review.md. Presets take `(fx, { target, ... })` and return
handles with `params`, `schema`, `enabled` and `destroy`; each exports
`<name>Def` for the registry, and `defineEffect` makes a site's own
entry with the params block made by the library. `play()` takes a
`Timing` in seconds everywhere. Pass fragments are `fn effect(uv)`.
The pass `Effect` struct changed: `viewport` is CSS px (device px is
`size_px`), `scroll` is the document scroll (it was `page_scroll`), and
the region-or-viewport origin that `scroll` held is `page_origin`, so
the names agree with layers and materials. Region passes take `target`
(`region` still works).

