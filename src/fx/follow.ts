import type { Affine } from '../dom/transform'
import { apply3, IDENTITY3, type Mat3 } from '../dom/transform3d'
import { log } from '../util/log'
import type { Target } from './target'

// Follow: run a callback with an element's frame (its box, its affine
// and, with depth, its 3D linear part) whenever it changes, before the
// frame's layers upload (docs/EFFECTS.md "Follow"). The usual partner of
// a Quads: build geometry in the element's local space and project it.

/** Where an element is this frame, as fx.follow hands it over. */
export interface FollowFrame {
  readonly target: Target
  /** False when the element has no node in the mirror: draw nothing. */
  readonly found: boolean
  /** The space `project` maps to (a Layer's `space`). */
  readonly space: 'doc' | 'viewport'
  /** Untransformed border-box size, CSS px. */
  readonly local: { w: number; h: number }
  /** Local box -> `space` (Target.xform). */
  readonly xform: Affine
  /** Local -> view, 3D (Target.depth); identity without depth. */
  readonly depth: Mat3
  /** Local (x, y, z) in CSS px (z toward the viewer at rest) -> `space`,
   * orthographic: the element's affine, plus z along its projected depth
   * axis. */
  project(x: number, y: number, z?: number): [number, number]
  /** A local direction in view space (x right, y down, z toward the
   * viewer). */
  toView(x: number, y: number, z: number): [number, number, number]
  /** The unit normal of the element's plane (local +z) in view space. */
  readonly normal: [number, number, number]
  /** Does a surface with local normal (x, y, z) face the viewer? With a
   * closed convex shape, drawing only these needs no sorting. */
  faces(x: number, y: number, z: number): boolean
}

export interface FollowOptions {
  /** Keep the element's 3D chain (Target.depth) so `project` can use z.
   * Default true. Costs a computed-style walk up its ancestors on each
   * read of it. */
  depth?: boolean
}

export interface Follow {
  readonly target: Target
  /** Run the callback on the next frame even if nothing moved (inputs of
   * your own changed). */
  refresh(): void
  destroy(): void
}

/** Runtime side (effects.ts). */
export interface FollowState {
  handle: Follow
  /** Per frame, before the layers: call back if anything changed. */
  frame(): void
}

/** A frame view over `t`'s current geometry. */
export function followFrame(t: Target): FollowFrame {
  const found = t.found
  const xform = t.xform
  const depth = t.depth ?? IDENTITY3
  const [a, b, c, d, e, f] = xform
  const zx = depth[6]
  const zy = depth[7]
  const n = unit(cross(apply3(depth, 1, 0, 0), apply3(depth, 0, 1, 0)))
  return {
    target: t,
    found,
    space: t.space,
    local: t.local,
    xform,
    depth,
    project(x, y, z = 0) {
      return [a * x + c * y + e + zx * z, b * x + d * y + f + zy * z]
    },
    toView: (x, y, z) => apply3(depth, x, y, z),
    normal: n,
    faces(x, y, z) {
      return apply3(depth, x, y, z)[2] > 1e-6
    }
  }
}

const cross = (
  u: [number, number, number],
  v: [number, number, number]
): [number, number, number] => [
  u[1] * v[2] - u[2] * v[1],
  u[2] * v[0] - u[0] * v[2],
  u[0] * v[1] - u[1] * v[0]
]

const unit = (v: [number, number, number]): [number, number, number] => {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 0 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 1]
}

/** What changes a frame: compared with the last call's. */
function keyOf(t: Target, depth: boolean): number[] {
  if (!t.found) {
    return [0]
  }
  const { w, h } = t.local
  return [
    1,
    t.space === 'doc' ? 0 : 1,
    w,
    h,
    ...t.xform,
    ...(depth ? (t.depth ?? IDENTITY3) : [])
  ]
}

const same = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])

/**
 * A Follow over `target` calling `cb` with its frame on the first frame
 * and whenever its geometry changes. `askDepth(on)` keeps (or stops
 * keeping) the element's 3D chain; `wake` requests a frame.
 */
export function createFollow(
  target: Target,
  cb: (f: FollowFrame) => void,
  opts: FollowOptions,
  deps: {
    askDepth: (on: boolean) => void
    wake: () => void
    remove: (s: FollowState) => void
  }
): FollowState {
  const depth = opts.depth ?? true
  if (depth) {
    deps.askDepth(true)
  }
  let last: number[] | null = null
  let dead = false
  const state: FollowState = {
    handle: {
      target,
      refresh() {
        last = null
        deps.wake()
      },
      destroy() {
        if (dead) {
          return
        }
        dead = true
        if (depth) {
          deps.askDepth(false)
        }
        deps.remove(state)
      }
    },
    frame() {
      const key = keyOf(target, depth)
      if (last && same(key, last)) {
        return
      }
      last = key
      try {
        cb(followFrame(target))
      } catch (e) {
        log.error('fx.follow callback failed:', e)
      }
    }
  }
  deps.wake()
  return state
}
