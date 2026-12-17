# `/fx` API review: where the contract can be simpler

Date: 2026-12-17. Status: done, with the changes listed under
"As built" at the end.

A pass over `src/fx/README.md`, the 22 presets, `builtin_effects.ts`
and the nine site effects on phobon.io, looking for places where the
same idea is spelled several ways, or where authors write boilerplate
the library could own. Each item says what it is today, what it would
become, whether it breaks callers, and what it removes.

## Summary

| # | Proposal | Breaks | Removes |
| --- | --- | --- | --- |
| 1 | One preset shape: `preset(fx, opts)`, element in `opts.target`, returns an `Effect` handle | Yes: 6 signatures, 3 return types | Most of `builtin_effects.ts` (265 lines); the presets *are* the registry |
| 2 | `defineEffect()`: the library owns an effect's params object | No (addition) | Hand-built params in every site effect and builtin wrapper |
| 3 | One `play(timing)` everywhere, seconds, the config's `Ease` | Yes: `morph` / `layoutMorph` (ms → s) | Four `play` signatures, two eases, one hand-rolled tween |
| 4 | Pass fragment `fn effect(uv) -> vec4f` | No (3-arg still accepted) | Two unused arguments in every pass |
| 5 | Layers take a `schema` and a `follow` (Quads and Follow folded in) | No (`fx.quads` kept as an alias) | The quads + follow + destroy-both dance |
| 6 | The same `fx` fields and coordinate helpers in every shader kind | Yes, for shaders reading pass `fx.viewport` | Device px vs CSS px for the same name |
| 7 | JS-facing points in viewport CSS px | Yes: `center` on `lens`, `rgbSplit`, `radialReveal` | uv vs page px vs viewport px |
| 8 | `continuous` detected the same way for every hook | No (a fix) | A rule with an exception |
| 9 | README as a reference, not a history | No | Milestone notes in the contract |

1 and 2 are the big ones: together they make "a preset", "a registry
entry" and "a site effect" the same thing. 4, 5 and 8 are additive and
safe. 3, 6 and 7 break callers in small, mechanical ways.

## 1. One preset shape

**Today.** Five call shapes and five return shapes:

```ts
blur(fx, { radius, region })            // -> Pass
dissolve(fx, target, { progress })      // -> Material      (element positional)
spotlight(fx, { target, radius })       // -> Material      (element in opts)
glow(fx, el, { width })                 // -> { layer, sdf, enabled, destroy }
gallery(fx, { images })                 // -> Layer
shockwave(fx, { speed })                // -> { pass, play(at), destroy }
morph(fx, el, { pieces })               // -> Morph
touchTrail(trail, { tap })              // -> TouchTrail    (no fx)
```

The element is `region`, `target`, `el` or positional depending on the
preset. `builtin_effects.ts` then wraps each one by hand into an
`EffectDef` so the config and editor can use it, and leaves out the five
that don't fit.

**Proposal.** Every preset is `preset(fx, opts)`. The element, when there
is one, is `opts.target` (Element or Target; `region` stays as an alias
for a while on passes). Every preset returns an `Effect`:

```ts
interface Effect<S> {
  readonly params: ParamValues<S>   // the Params proxy, as today
  readonly schema: S
  enabled: boolean
  play?(timing?: Timing): Promise<void>   // see 3
  destroy(): void
  // What it's built from, for advanced use (one of):
  readonly pass?: Pass<S>
  readonly layer?: Layer<S>
  readonly material?: Material<S>
}
```

That is the registry's `EffectHandle` already. Each preset module also
exports its definition (`blur.def = { id, label, scopes, schema }`), so
`BUILTINS` is a list of imports and `builtin_effects.ts` shrinks to the
motion channels it adds. Presets that need more than params (`gallery`'s
images, `morph`'s capture/settle) keep their extra methods on the handle
but still have `params`, `enabled`, `destroy`.

**Breaks:** `dissolve`, `ripple`, `reveal`, `glow`, `morph` (element
moves into opts), `touchTrail` (takes `fx` with `trail` in opts);
`glow`, `shockwave`, `morph`, `layoutMorph` gain `params` / `enabled`
where they lack them. Code that used the returned Pass / Layer /
Material directly keeps working for the common members (`params`,
`enabled`, `destroy`); anything else moves to `.pass` / `.layer` /
`.material`.

## 2. `defineEffect`: the library owns the params

**Today.** A site effect builds its own `params` object: `defaults()`,
then `Object.defineProperty` per key, or `forward()` to another object,
or `liveParams()` (added this week to cut the repetition). Every effect
in `builtin_effects.ts` and on phobon.io does a version of this. The
library already has the right object, `createParams(schema, onChange)`:
the Proxy that every Pass, Layer and Material uses.

**Proposal.**

```ts
export const explode = defineEffect({
  id: 'explode', label: 'Explode', scopes: ['element'], schema,
  create(fx, el, params) {           // params: the ParamValues proxy
    const apply = () => { /* read params.progress etc. */ }
    apply()
    return {
      changed: apply,                // called after any param write
      enabled: (on) => { ... },      // optional
      destroy() { ... },
    }
  },
})
```

`defineEffect` makes the params block, calls `changed(key)` after each
write, and assembles the `EffectHandle` (`params`, `schema`, `enabled`,
`destroy`). An effect that wraps a pass (`print`) passes the pass's own
params through instead: `return { params: pass.params, ... }`.

**Breaks:** nothing; `registerEffect({ ... create })` keeps working.
**Removes:** `defaults`, `forward`, `liveParams` in phobon's
`context.ts`, and the hand-built params in about half of the builtin
wrappers.

## 3. One `play`

**Today.**

```ts
motion.play({ duration = 0.6, delay = 0 })   // s, linear or motion.ease
morph.play(ms = 1100, ease = (t) => t, keep)  // ms, an easing function
layoutMorph.play(ms = 700, ease)              // ms
shockwave.play(at?)                           // a position, no timing
config trigger: { duration: 0.6, ease: [..] | { spring: {..} } }   // s
```

Three units-and-ease conventions, and `motion.play` has its own small
tween while the config has a better one (`fx/tween.ts`, `Animator`, with
springs and interruption).

**Proposal.** `play(timing?: Timing)` everywhere, where `Timing` is the
config's `{ duration?: s, delay?: s, ease?: Bezier | { spring } }`, run
by the same `Animator`. Presets with an extra input take it in the same
object (`shockwave.play({ at })`, `morph.play({ keep: true })`). Export
the tween as `fx.animate(params, to, timing)` for code that wants a
tween without bringing in GSAP or Motion (the recipes for those stay).

**Breaks:** `morph.play(1100)` becomes `morph.play({ duration: 1.1 })`;
same for `layoutMorph`; `shockwave.play(el)` becomes
`shockwave.play({ at: el })`.

## 4. Pass fragments: `effect(uv)`

**Today.** `fn effect(uv : vec2f, src : texture_2d<f32>, smp : sampler)
-> vec4f`. No preset reads `src` or `smp`: they all call `sample(uv)`,
and the README tells authors to. The TypeGPU form has to spell
`[d.vec2f, d.texture2d(d.f32), d.sampler()]`.

**Proposal.** `fn effect(uv : vec2f) -> vec4f` and
`tgpu.fn([d.vec2f], d.vec4f)`. The runtime tells the two apart by
signature (it already checks tgpu signatures) and keeps accepting the
3-argument form. `fx_src` / `fx_smp` stay in scope for anyone who
needs the raw texture.

**Breaks:** nothing.

## 5. Layers with a schema and a follow

**Today.** `fx.layer` (raw floats, `stride`), `fx.quads` (a Layer whose
instances are a TypeGPU struct) and `fx.follow` (a change-driven
callback). An effect that draws geometry from an element (`slab`) makes
a Quads and a Follow and must destroy both.

**Proposal.** `fx.layer` takes either `stride` (as now) or `schema`
(what Quads does: `set`, `clear`, default hooks with `corners`), and an
optional `follow: el` with `build(frame, layer)` called when the
element's geometry changes. `fx.quads` stays as an alias; `fx.follow`
stays for callbacks that don't draw.

```ts
const sides = fx.layer({
  name: 'slab', count: 5, schema: QuadItem, place: { before: el },
  follow: el,
  build(frame, layer) { layer.clear(); /* layer.set(i, { corners }) */ },
})
sides.refresh()      // rebuild now (a param of your own changed)
sides.destroy()      // one handle
```

**Breaks:** nothing.

## 6. The same names mean the same things in every shader

**Today.** Each kind declares its own `fx` struct, and the shared names
don't agree:

| field | pass (`Effect`) | layer (`LayerFx`) | material (`MaterialFx`) |
| --- | --- | --- | --- |
| `viewport` | device px | CSS px | CSS px |
| `scroll` | viewport origin (a region: the element's page position) | real scroll | real scroll |
| `texel` | 1 device px in uv | — | — |

Coordinate helpers differ by kind too: passes have `viewport_to_uv`,
`page_to_uv`, `uv_to_page`, `uv_to_viewport`; layers have
`viewport_to_page` and `page_to_viewport`; trails are `trail(uv)` in
passes and `trail_page(p)` in layers and materials.

**Proposal.** `fx.viewport` is CSS px everywhere (passes gain
`fx.viewport_px` for device px if anything needs it; `fx.texel` stays),
`fx.scroll` is the real document scroll everywhere (passes keep their
region origin as `fx.origin_page`), and every kind gets
`viewport_to_page` / `page_to_viewport` and `trail_page(p)`.

**Breaks:** pass shaders reading `fx.viewport` (nine presets, all
internal) and `fx.scroll` in region passes. Mechanical.

## 7. Points from JS are viewport CSS px

**Today.** `lens({ center })`, `rgbSplit({ center })` and
`radialReveal`'s `params.center` are uv (0..1 of the viewport);
`shockwave.play([x, y])` and `pointer.clicks` are page CSS px;
`fx.pointer.x/y` is viewport CSS px. phobon's page transition converts
a click to uv by hand.

**Proposal.** Anything set from JS is viewport CSS px (what
`clientX/Y` give), as `[x, y]`; shaders convert. Positions the runtime
reports keep saying which space they're in (`pageX`, `clicks` in page
px, since they must survive scrolling).

**Breaks:** `center` on `lens`, `rgbSplit` and `radialReveal`.

## 8. `continuous` detected the same way everywhere

**Today.** `continuous` defaults to true when a hook reads `fx.time` or
`fx.elapsed`, by inspecting WGSL strings and resolved tgpu.fn layer and
material hooks, but not tgpu.fn pass fragments, and not on the inert
runtime. A TypeGPU pass that animates with `gpu.time` needs
`continuous: true` spelled out.

**Proposal.** Inspect the resolved WGSL of every hook kind. **Breaks:**
nothing (passes that set it keep it).

## 9. The README as a reference

The contract opens with milestone history (M1, M2, M3b, M4) and mixes
what authors need with internals (uniform byte offsets, bind group
numbers). Proposal: open with a one-screen table, "what do I reach
for" (post-process the page → `pass`; re-shade an element → `material`;
draw new geometry → `layer`; move an element → `transform` / `motion`;
change between pages → `transition`; tune in the editor →
`defineEffect` + config), then one section per primitive in the same
order (options, handle, shader scope, example), and move offsets,
binding numbers and milestone notes to an appendix and to
`docs/EFFECTS.md`.

## Kept as they are

- `RenderGraph` stays one wide interface (ADR 0001).
- `transform` and `motion` stay separate: a motion is a transform with
  from/to channels and costs little to keep.
- Params schemas (`{ type: 'f32', default, min, max }`) and TypeGPU
  structs stay two languages: params need defaults and ranges for the
  editor, instance structs need WGSL layout. `schema` in 5 is the
  TypeGPU kind.

## Order of work

1. 4, 8, 2, 5: additive, no caller changes. `defineEffect` first so the
   rest can use it.
2. 1 and 3 together, preset by preset (each preset is touched once:
   new signature, `Effect` return, `play(timing)`, and the readability
   pass done on phobon.io's effects). The fx harness goldens shouldn't
   move: the pixels are the same.
3. 6 and 7, with the shaders they touch.
4. 9 last, describing what's there.

On phobon.io: `trailPage`, `trailImage`, `pageTransition`, `rowHover`,
`hoverTilt`, `explode`, `lift`, `slab`, `print` move to `defineEffect`;
`pageTransition` drops its uv conversion (7) and `radialReveal`'s
`center`; `fx.config.json` is unaffected (ids and params don't change).

## As built

Where the implementation differs from the proposals above:

- 1: each preset exports its registry entry as `<name>Def` (made with
  `presetDef(meta, preset)` in `fx/define.ts`), not `preset.def`.
  `BUILTINS` lists them plus `motionDef`. `glow` and `shockwave` return
  their own handles with `params` / `schema` / `enabled` / `destroy`;
  passes, layers and materials are returned as they are (they already
  have those members). `Targeted` is the shared `{ target? }` option.
- 3: `motion.play`, `morph.play` and `layoutMorph.play` take
  `Timing` (seconds, the config's eases, linear by default) and run on
  `tweenNumber` (`fx/tween.ts`). No `fx.animate`: GSAP and Motion cover
  it, and `tweenNumber` stays internal. The layout playground's
  in-out-cubic function became the bezier `[0.65, 0, 0.35, 1]`.
- 5: `fx.layer({ item, follow, build })` makes an `ItemLayer`; the
  schema option is `item`, since `schema` already names a params
  schema. `fx.quads` is that with `QuadItem`.
- 6: the pass struct's fields: `viewport` (CSS px), `size_px` (device
  px, what `viewport` was), `scroll` (the document scroll, what
  `page_scroll` was) and `page_origin` (the page point at uv (0, 0),
  what `scroll` was). The layer and material helpers are unchanged.
- 7: params set from the config stay in uv (`lens.center`,
  `rgbSplit.center`, `radialReveal`'s `center`): they're numbers in a
  JSON file and uv doesn't depend on the window size. Points passed to
  methods take viewport CSS px, an Element / Target, or a MouseEvent:
  `shockwave.play({ at })`, `radialReveal(...).capture({ at })`.

