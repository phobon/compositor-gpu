import type { MotionValues } from './motion'
import type { ParamSchema } from './params'
import { blurDef } from './presets/blur'
import { clickRippleDef } from './presets/click_ripple'
import { cursorGlowDef } from './presets/cursor_glow'
import { developDef } from './presets/develop'
import { displaceDef } from './presets/displace'
import { dissolveDef } from './presets/dissolve'
import { edgeLensDef } from './presets/edge_lens'
import { glitchSlicesDef } from './presets/glitch_slices'
import { glowDef } from './presets/glow'
import { lensDef } from './presets/lens'
import { progressiveBlurDef } from './presets/progressive_blur'
import { revealDef } from './presets/reveal'
import { rgbSplitDef } from './presets/rgb_split'
import { rippleDef } from './presets/ripple'
import { shockwaveDef } from './presets/shockwave'
import { spotlightDef } from './presets/spotlight'
import { textStaggerDef } from './presets/text_stagger'
import { vignetteDef } from './presets/vignette'
import type { EffectDef } from './registry'

// The registry entries (registry.ts) the config can name. Each preset
// exports its own (`<name>Def`, from presetDef in define.ts); motion's is
// here because fx.motion is a primitive. Left out: gallery, morph,
// layoutMorph, radialReveal and touchTrail, which take inputs beyond
// params (images, poses, states, a trail).

const CHANNELS = ['x', 'y', 'scale', 'rotate', 'opacity'] as const
const REST: Pick<MotionValues, (typeof CHANNELS)[number]> = {
  x: 0,
  y: 0,
  scale: 1,
  rotate: 0,
  opacity: 1
}
const RANGE: Record<(typeof CHANNELS)[number], [number, number]> = {
  x: [-400, 400],
  y: [-400, 400],
  scale: [0, 2],
  rotate: [-180, 180],
  opacity: [0, 1]
}

const motionSchema: ParamSchema = {
  progress: { type: 'f32', default: 0, min: 0, max: 1 }
}
for (const side of ['from', 'to'] as const) {
  for (const ch of CHANNELS) {
    const [min, max] = RANGE[ch]
    motionSchema[`${side}.${ch}`] = {
      type: 'f32',
      default: REST[ch],
      min,
      max
    }
  }
}

const requireElement = (el: Element | null): Element => {
  if (!el) {
    throw new Error('fx config: motion needs an element')
  }
  return el
}

/** fx.motion with flat params (`from.y`, `to.scale`, `progress`); its
 * own ease stays linear, the trigger's timing eases progress. */
const motionDef: EffectDef = {
  id: 'motion',
  label: 'Motion',
  scopes: ['element'],
  schema: motionSchema,
  create(fx, el) {
    const m = fx.motion(requireElement(el), { from: REST, to: REST })
    const params: Record<string, unknown> = {}
    for (const side of ['from', 'to'] as const) {
      for (const ch of CHANNELS) {
        Object.defineProperty(params, `${side}.${ch}`, {
          enumerable: true,
          get: () => m.params[side][ch],
          set: (v: number) => {
            m.params[side][ch] = v
          }
        })
      }
    }
    Object.defineProperty(params, 'progress', {
      enumerable: true,
      get: () => m.progress,
      set: (v: number) => {
        m.progress = v
      }
    })
    return {
      params,
      get enabled() {
        return m.enabled
      },
      set enabled(v: boolean) {
        m.enabled = v
      },
      destroy: () => m.destroy()
    }
  }
}

export const BUILTINS: readonly EffectDef[] = [
  blurDef,
  progressiveBlurDef,
  displaceDef,
  rgbSplitDef,
  glitchSlicesDef,
  lensDef,
  vignetteDef,
  edgeLensDef,
  cursorGlowDef,
  clickRippleDef,
  shockwaveDef,
  spotlightDef,
  dissolveDef,
  rippleDef,
  revealDef,
  developDef,
  textStaggerDef,
  glowDef,
  motionDef
]
