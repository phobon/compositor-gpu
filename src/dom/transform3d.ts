// 3D linear parts of CSS transforms, for effects that need an element's
// depth axis (Target.depth, fx.follow). Pure functions, no DOM access.
//
// The reader flattens every transform to 2D (transform.ts); this keeps
// the 3×3 linear part of the chain instead, for the few elements an
// effect asks about (SceneReader.depth). Perspective is ignored: the
// view is orthographic, as the mirror draws it.

import { hasTransform, type TransformStyle } from './transform'

/** Column-major 3×3 linear part: columns are the images of the local x,
 * y and z axes in view space (x right, y down, z toward the viewer, CSS
 * px). */
export type Mat3 = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number
]

export const IDENTITY3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1]

/** a · b. */
export function mul3(a: Mat3, b: Mat3): Mat3 {
  const out: number[] = []
  for (let c = 0; c < 3; c++) {
    const [x, y, z] = [b[c * 3] ?? 0, b[c * 3 + 1] ?? 0, b[c * 3 + 2] ?? 0]
    for (let r = 0; r < 3; r++) {
      out.push((a[r] ?? 0) * x + (a[3 + r] ?? 0) * y + (a[6 + r] ?? 0) * z)
    }
  }
  return out as Mat3
}

/** `m` flattened into its parent's plane (`transform-style: flat`): the
 * z of everything it maps is dropped, and its own depth axis becomes the
 * parent's (the plane's normal), scaled by its area scale, so a flattened
 * element still has a direction to extrude along. */
export function flatten3(m: Mat3): Mat3 {
  const s = Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3]))
  return [m[0], m[1], 0, m[3], m[4], 0, 0, 0, s]
}

/** `m` applied to the direction (x, y, z). */
export function apply3(
  m: Mat3,
  x: number,
  y: number,
  z: number
): [number, number, number] {
  return [
    m[0] * x + m[3] * y + m[6] * z,
    m[1] * x + m[4] * y + m[7] * z,
    m[2] * x + m[5] * y + m[8] * z
  ]
}

/** Linear part of a computed `transform` (`matrix(…)`, `matrix3d(…)`),
 * or null for none / identity / unparsable. */
export function parseTransform3(s: string): Mat3 | null {
  if (!s || s === 'none') {
    return null
  }
  const m = /^(matrix|matrix3d)\(([^)]*)\)$/.exec(s.trim())
  if (!m) {
    return null
  }
  const v = (m[2] ?? '').split(',').map((t) => Number.parseFloat(t))
  let out: Mat3
  if (m[1] === 'matrix') {
    if (v.length !== 6) {
      return null
    }
    out = [v[0] ?? 1, v[1] ?? 0, 0, v[2] ?? 0, v[3] ?? 1, 0, 0, 0, 1]
  } else {
    if (v.length !== 16) {
      return null
    }
    // matrix3d lists columns: (m11 m12 m13 m14) is the image of x.
    out = [
      v[0] ?? 1,
      v[1] ?? 0,
      v[2] ?? 0,
      v[4] ?? 0,
      v[5] ?? 1,
      v[6] ?? 0,
      v[8] ?? 0,
      v[9] ?? 0,
      v[10] ?? 1
    ]
  }
  return out.every(Number.isFinite) && !isIdentity(out) ? out : null
}

const isIdentity = (m: Mat3): boolean => m.every((v, i) => v === IDENTITY3[i])

const ANGLE = /^(-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(deg|rad|turn|grad)$/i

function angleRad(tok: string): number | null {
  const m = ANGLE.exec(tok)
  if (!m) {
    return null
  }
  const n = Number.parseFloat(m[1] ?? '')
  const unit = (m[2] ?? '').toLowerCase()
  const k =
    unit === 'deg'
      ? Math.PI / 180
      : unit === 'grad'
        ? Math.PI / 200
        : unit === 'turn'
          ? 2 * Math.PI
          : 1
  return n * k
}

/** A computed `rotate` value (`30deg`, `x 30deg`, `1 1 0 30deg`) as the
 * matrix of rotate3d(x, y, z, θ), or null for none / identity. */
export function parseRotate3(v: string | undefined): Mat3 | null {
  if (!v || v === 'none') {
    return null
  }
  const toks = v.trim().split(/\s+/)
  const theta = angleRad(toks[toks.length - 1] ?? '')
  if (theta === null || theta === 0) {
    return null
  }
  let x = 0
  let y = 0
  let z = 1
  if (toks.length === 2) {
    const axis = toks[0]
    x = axis === 'x' ? 1 : 0
    y = axis === 'y' ? 1 : 0
    z = axis === 'z' ? 1 : 0
    if (x + y + z === 0) {
      return null
    }
  } else if (toks.length === 4) {
    x = Number.parseFloat(toks[0] ?? '')
    y = Number.parseFloat(toks[1] ?? '')
    z = Number.parseFloat(toks[2] ?? '')
    const len = Math.hypot(x, y, z)
    if (!Number.isFinite(len) || len === 0) {
      return null
    }
    x /= len
    y /= len
    z /= len
  } else if (toks.length !== 1) {
    return null
  }
  const c = Math.cos(theta)
  const s = Math.sin(theta)
  const t = 1 - c
  // CSS Transforms 2, rotate3d(): columns (m11 m12 m13), (m21 …), (m31 …).
  return [
    1 + t * (x * x - 1),
    z * s + x * y * t,
    -y * s + x * z * t,
    -z * s + x * y * t,
    1 + t * (y * y - 1),
    x * s + y * z * t,
    y * s + x * z * t,
    -x * s + y * z * t,
    1 + t * (z * z - 1)
  ]
}

function factor(tok: string | undefined, fallback: number): number {
  if (tok === undefined) {
    return fallback
  }
  const n = Number.parseFloat(tok)
  return tok.endsWith('%') ? n / 100 : n
}

/** A computed `scale` value (`1.2`, `1.2 0.8`, `1 1 2`), or null for
 * none / identity. */
export function parseScale3(v: string | undefined): Mat3 | null {
  if (!v || v === 'none') {
    return null
  }
  const toks = v.trim().split(/\s+/)
  const sx = factor(toks[0], Number.NaN)
  const sy = factor(toks[1], sx)
  const sz = factor(toks[2], 1)
  if (![sx, sy, sz].every(Number.isFinite)) {
    return null
  }
  const m: Mat3 = [sx, 0, 0, 0, sy, 0, 0, 0, sz]
  return isIdentity(m) ? null : m
}

/** An element's own linear transform, `rotate · scale · transform`
 * (`translate` has no linear part); null at identity. */
export function ownLinear3(s: TransformStyle): Mat3 | null {
  if (!hasTransform(s)) {
    return null
  }
  let m: Mat3 | null = null
  for (const part of [
    parseRotate3(s.rotate),
    parseScale3(s.scale),
    parseTransform3(s.transform)
  ]) {
    if (part) {
      m = m ? mul3(m, part) : part
    }
  }
  return m
}

/** One step of an element's chain, from the element up: its own linear
 * transform (null: none, or it can't be transformed) and whether it keeps
 * its children in 3D (`transform-style: preserve-3d`). */
export interface ChainLink {
  own: Mat3 | null
  preserve3d: boolean
}

/**
 * The 3D linear part from an element's local box to the view. `links[0]`
 * is the element, then its ancestors up to the root. Children of an
 * element that doesn't preserve 3D are flattened into its plane before a
 * transform above it applies; with no transform above, the flattening is
 * only the projection onto the screen, and the depth is kept (it says
 * which way the element faces).
 */
export function chainLinear3(links: readonly ChainLink[]): Mat3 {
  let m: Mat3 = links[0]?.own ?? IDENTITY3
  let flat = false
  for (let i = 1; i < links.length; i++) {
    const p = links[i] as ChainLink
    flat ||= !p.preserve3d
    if (p.own) {
      if (flat) {
        m = flatten3(m)
        flat = false
      }
      m = mul3(p.own, m)
    }
  }
  return m
}
