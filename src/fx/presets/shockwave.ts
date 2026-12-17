import { applyOptions, presetDef } from '../define'
import type { Effects, Pass } from '../effects'
import type { ParamValues } from '../params'
import type { Target } from '../target'

// Shockwave: a wave that bursts out from a point and passes over the page.
//
// A fullscreen pass. It starts as a bulge at `origin` and becomes a ring
// whose front travels outward at `speed` CSS px/s. Its strength:
//
//   strength = exp(−age / decay) × (ramp in over 80 ms) × (ramp out over
//              the last fifth of `life`)
//
// and it's gone after `life` s. The ring itself is a gaussian `width` CSS
// px across around the front. Where it passes, the page:
//
// - magnifies toward the origin by up to `bulge`;
// - gets a zoom blur `zoom` × the distance from the origin long, taken in
//   `taps` samples (fewer where the ring is faint);
// - splits red and blue apart radially by `split` × the distance, plus a
//   fixed `fringe` px.
//
// Pixels off the ring copy through. This is the morph's look
// (docs/EFFECTS.md, Morph), usable on its own.
//
// play() starts a wave and switches the pass off after `life`. The wave's
// age is `fx.elapsed` (time since the pass was enabled), so enabling the
// pass directly (as the test harness does, with the clock pinned) shows
// the wave at that age and leaves it on. Under reduced motion play() does
// nothing.

const FRAGMENT = /* wgsl */ `
fn effect(uv : vec2f) -> vec4f {
  let age = fx.elapsed;
  let life = max(params.life, 1e-3);
  if (age >= life) {
    return sample(uv);
  }
  let rampIn = min(1.0, age / 0.08);
  let rampOut = 1.0 - max(0.0, (age - life * 0.8) / (life * 0.2));
  let strength = exp(-age / max(params.decay, 0.01)) * rampIn * rampOut;

  // Everything below in CSS px within the viewport.
  let origin = page_to_uv(params.origin) * fx.viewport;
  let fromOrigin = uv * fx.viewport - origin;
  let distance = length(fromOrigin);

  // The ring: a gaussian around the front (at the origin when it starts).
  let fromFront = (distance - age * params.speed) / max(params.width, 1.0);
  let ringShape = exp(-fromFront * fromFront);
  if (strength <= 0.0 || ringShape < 0.004) {
    return sample(uv);
  }
  let ring = strength * ringShape;

  // Magnified position, and how far the zoom blur and split reach here.
  let magnified = origin + fromOrigin * (1.0 - params.bulge * ring);
  let zoom = params.zoom * ring;
  let split = params.split * ring;
  let outward = select(vec2f(0.0), fromOrigin / max(distance, 1e-3), distance > 1e-3);
  let fringe = outward * params.fringe * ring;

  // Zoom blur: average taps reads spread along the line to the origin,
  // each with the colour split (fewer taps where the ring is faint).
  let taps = max(u32(ceil(params.taps * ringShape)), 1u);
  var sum = vec4f(0.0);
  for (var j = 0u; j < taps; j++) {
    var along = 0.0;                                  // -zoom/2 .. zoom/2
    if (taps > 1u) {
      along = (f32(j) / f32(taps - 1u) - 0.5) * zoom;
    }
    let toMagnified = magnified - origin;
    let red = sample((origin + toMagnified * (1.0 + along + split) + fringe) / fx.viewport);
    let green = sample((origin + toMagnified * (1.0 + along)) / fx.viewport);
    let blue = sample((origin + toMagnified * (1.0 + along - split) - fringe) / fx.viewport);
    sum += vec4f(red.r, green.g, blue.b, max(max(red.a, green.a), blue.a));
  }
  return sum / f32(taps);
}
`

export const schema = {
  /** Page (document) CSS px; play() sets it. */
  origin: { type: 'vec2', default: [0, 0] },
  /** CSS px per second. */
  speed: { type: 'f32', default: 520, min: 0, max: 4000 },
  /** Seconds until the wave is gone. */
  life: { type: 'f32', default: 2.2, min: 0.1, max: 10 },
  /** Fade time constant, seconds. */
  decay: { type: 'f32', default: 0.9, min: 0.05, max: 10 },
  /** Magnification at the ring's peak, 0..0.9. */
  bulge: { type: 'f32', default: 0.22, min: 0, max: 0.9 },
  /** Ring width, CSS px. */
  width: { type: 'f32', default: 140, min: 10, max: 800 },
  /** Zoom blur length, as a fraction of the distance from the origin. */
  zoom: { type: 'f32', default: 0.08, min: 0, max: 0.4 },
  /** Red/blue split growing with distance, fraction. */
  split: { type: 'f32', default: 0.03, min: 0, max: 0.1 },
  /** Red/blue fringe, CSS px. */
  fringe: { type: 'f32', default: 6, min: 0, max: 40 },
  taps: { type: 'f32', default: 8, min: 1, max: 16 }
} as const

export type ShockwaveSchema = typeof schema

export interface ShockwaveOptions {
  speed?: number
  life?: number
  decay?: number
  bulge?: number
  width?: number
  zoom?: number
  split?: number
  fringe?: number
  taps?: number
  /** Default false: off until play(). */
  enabled?: boolean
  name?: string
}

/** Where a wave starts: an element's (or target's) centre, a pointer
 * or mouse event's position, or a point in viewport CSS px. */
export type WaveOrigin =
  | Element
  | Target
  | MouseEvent
  | readonly [number, number]

export interface Shockwave {
  readonly params: ParamValues<ShockwaveSchema>
  readonly schema: ShockwaveSchema
  readonly pass: Pass<ShockwaveSchema>
  /** The pass (play() switches it on and off). */
  enabled: boolean
  /**
   * Start a wave now from `at` (default: the middle of the viewport). A
   * wave already running restarts. Nothing under reduced motion.
   */
  play(opts?: { at?: WaveOrigin }): void
  destroy(): void
}

const isTarget = (v: unknown): v is Target =>
  typeof v === 'object' && v !== null && 'rect' in v && 'found' in v

export function shockwave(fx: Effects, opts: ShockwaveOptions = {}): Shockwave {
  const pass = fx.pass({
    name: opts.name ?? 'shockwave',
    fragment: FRAGMENT,
    params: schema,
    // The fringe reaches outward by `fringe`; the zoom samples are
    // clamped to what the scene holds.
    radius: (p) => p.fringe + 32,
    enabled: opts.enabled ?? false
  })
  const p = pass.params
  applyOptions(p, opts, [
    'speed',
    'life',
    'decay',
    'bulge',
    'width',
    'zoom',
    'split',
    'fringe',
    'taps'
  ])
  let timer: ReturnType<typeof setTimeout> | undefined

  /** `at` as a page point, CSS px (the shader's `origin`). */
  const originOf = (at: WaveOrigin | undefined): [number, number] => {
    const scroll: [number, number] = [window.scrollX, window.scrollY]
    if (at instanceof MouseEvent) {
      return [at.clientX + scroll[0], at.clientY + scroll[1]]
    }
    if (Array.isArray(at)) {
      return [(at[0] ?? 0) + scroll[0], (at[1] ?? 0) + scroll[1]]
    }
    if (at) {
      // A target's rect is the mirror's (no layout read); an element
      // goes through its target.
      const t = isTarget(at) ? at : fx.target(at as Element)
      if (t.found) {
        const r = t.rect
        const fixed = t.space === 'viewport'
        return [
          r.x + r.width / 2 + (fixed ? scroll[0] : 0),
          r.y + r.height / 2 + (fixed ? scroll[1] : 0)
        ]
      }
    }
    return [
      scroll[0] + window.innerWidth / 2,
      scroll[1] + window.innerHeight / 2
    ]
  }

  return {
    params: p,
    schema,
    pass,
    get enabled() {
      return pass.enabled
    },
    set enabled(v: boolean) {
      pass.enabled = v
    },
    play({ at } = {}) {
      if (fx.reducedMotion) {
        return
      }
      p.origin = originOf(at)
      // Re-enabling restarts fx.elapsed: the wave's age.
      pass.enabled = false
      pass.enabled = true
      clearTimeout(timer)
      timer = setTimeout(
        () => {
          pass.enabled = false
        },
        p.life * 1000 + 50
      )
    },
    destroy() {
      clearTimeout(timer)
      pass.destroy()
    }
  }
}

/** For the config: `play` triggers start a wave from the element or
 * the page point (CSS px) they report. */
export const shockwaveDef = presetDef(
  {
    id: 'shockwave',
    label: 'Shockwave',
    scopes: ['page'],
    schema,
    impulse: true
  },
  (fx: Effects) => {
    const wave = shockwave(fx)
    return {
      params: wave.params,
      get enabled() {
        return wave.enabled
      },
      set enabled(v: boolean) {
        wave.enabled = v
      },
      play: (at) =>
        wave.play({
          at:
            at === null
              ? undefined
              : 'nodeType' in at
                ? at
                : [at[0] - window.scrollX, at[1] - window.scrollY]
        }),
      destroy: () => wave.destroy()
    }
  }
)
