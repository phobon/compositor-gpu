import type { Effects } from './effects'
import { createParams, type ParamSchema, type ParamValues } from './params'
import type { EffectDef, EffectHandle, EffectScope } from './registry'
import type { Target } from './target'

// Effects as the config, the editor and code all see them
// (docs/fx_api_review.md, items 1 and 2).
//
// An Effect is anything with live params, an on/off switch and a
// destroy: every preset returns one (a Pass, Layer and Material already
// are one), and the registry's EffectHandle is the same shape.
// defineEffect() builds the handle for a site's own effect around a
// params block the library owns; presetDef() turns a preset into a
// registry entry.

/** What every preset returns and the config holds. */
export interface Effect<S extends ParamSchema = ParamSchema> {
  /** Live params: write them (or tween them) to change the effect. */
  readonly params: ParamValues<S>
  /** The params' schema: names, types, defaults and ranges. */
  readonly schema: S
  enabled: boolean
  destroy(): void
}

/** The element an effect applies to, as presets take it. */
export interface Targeted {
  /** The element (or its Target). Presets that work on the whole page
   * without one leave it out. */
  target?: Element | Target
}

/** What a defineEffect `create` returns. */
export interface EffectParts {
  /** After any write to the params (one call per write). */
  changed?(): void
  /** When the effect is turned on or off; without it `enabled` is only
   * a flag `changed` can read. */
  enabled?(on: boolean): void
  /** For an `impulse` effect: start it (from an element, a page point in
   * CSS px, or nowhere in particular). */
  play?(at: Element | readonly [number, number] | null): void
  destroy?(): void
}

/** A site's own effect, for the config and the editor. */
export interface EffectSpec<S extends ParamSchema> {
  /** The name a config uses (`"effect": "explode"`). */
  id: string
  label: string
  /** 'page': created once with no element; 'element': on each match. */
  scopes: readonly EffectScope[]
  schema: S
  /** `play` triggers call the handle's play() instead of tweening a
   * `progress` param. */
  impulse?: boolean
  /** The editor's glyph, by the name of a built-in effect whose glyph
   * fits; else a monogram of the label. */
  glyph?: string
  /**
   * Build the effect on `el` (null on the page). `params` is its live
   * params block, already at the schema's defaults: read it whenever you
   * apply the effect; `changed` runs after every write to it.
   */
  create(
    fx: Effects,
    el: Element | null,
    params: ParamValues<S>,
    handle: { readonly enabled: boolean }
  ): EffectParts
}

/**
 * A registry entry (registerEffect) whose handle the library assembles:
 * a params block from `schema` (the same Proxy passes and layers use:
 * f32 as numbers, the rest as arrays, writes copied in), `enabled`, and
 * `destroy`.
 *
 * ```ts
 * const lift = defineEffect({
 *   id: 'lift', label: 'Lift', scopes: ['element'], schema,
 *   create(fx, el, params) {
 *     const apply = () => { el.style.translate = `0 0 ${params.height}px` }
 *     return { changed: apply, destroy: () => el.style.removeProperty('translate') }
 *   },
 * })
 * ```
 */
export function defineEffect<S extends ParamSchema>(
  spec: EffectSpec<S>
): EffectDef {
  return {
    id: spec.id,
    label: spec.label,
    scopes: spec.scopes,
    schema: spec.schema,
    impulse: spec.impulse,
    glyph: spec.glyph,
    create(fx, el): EffectHandle {
      let on = true
      // Writes before create() returns (none expected) are dropped.
      let parts: EffectParts | null = null
      const block = createParams(spec.schema, () => parts?.changed?.())
      const state = {
        get enabled() {
          return on
        }
      }
      parts = spec.create(fx, el, block.values, state)
      const p = parts
      return {
        params: block.values as Record<string, unknown>,
        get enabled() {
          return on
        },
        set enabled(v: boolean) {
          if (v !== on) {
            on = v
            p.enabled?.(v)
          }
        },
        play: p.play ? (at) => p.play?.(at) : undefined,
        destroy() {
          p.destroy?.()
        }
      }
    }
  }
}

/**
 * A preset as a registry entry: `make(fx, { target })` with the matched
 * element (none on the page). An element-only preset created on the page
 * throws, which the config reports.
 */
export function presetDef<S extends ParamSchema>(
  meta: {
    id: string
    label: string
    scopes: readonly EffectScope[]
    schema: S
    impulse?: boolean
    glyph?: string
  },
  // Any preset: page-only ones take options without `target`, which
  // they're never given.
  make: (fx: Effects, opts: never) => EffectHandle
): EffectDef {
  return {
    ...meta,
    create(fx, el) {
      if (!el && !meta.scopes.includes('page')) {
        throw new Error(`${meta.id} needs an element`)
      }
      const opts: Targeted = el ? { target: el } : {}
      return make(fx, opts as never)
    }
  }
}

/**
 * Copy the options a preset was given into its params: each of `keys`
 * whose value in `opts` isn't undefined (arrays are copied by the params
 * proxy). Presets call it once after creating their pass, layer or
 * material.
 */
export function applyOptions<O extends object>(
  params: object,
  opts: O,
  keys: readonly (keyof O & string)[]
): void {
  const target = params as Record<string, unknown>
  for (const key of keys) {
    const value = opts[key]
    if (value !== undefined) {
      target[key] = Array.isArray(value) ? [...value] : value
    }
  }
}
