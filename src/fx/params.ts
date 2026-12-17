import * as d from 'typegpu/data'
import { floatOffsets, structWgsl } from '../gpu/schema'

// Params: a schema → a Proxy of plain numbers / float arrays, the WGSL
// `struct Params` it implies (a TypeGPU d.struct), and a Float32Array
// packed in that struct's uniform layout. See src/fx/README.md.

export type ParamType =
  | 'f32'
  | 'i32'
  | 'u32'
  | 'bool'
  | 'vec2'
  | 'vec3'
  | 'vec4'
  | 'color'

export interface ParamDef {
  type: ParamType
  /** A number for f32, i32 and u32; true or false for bool; an array for
   * vectors; '#rrggbb[aa]' or [r,g,b,a] for colour. */
  default: number | boolean | readonly number[] | string
  /** Metadata for UIs; writes are not clamped. */
  min?: number
  max?: number
  /** For UIs: the increment a slider moves in (i32 and u32: 1). */
  step?: number
  /** 'vec4' only: an array of this many vec4s (`array<vec4f, count>`,
   * indexable in WGSL), its value one flat array of 4 × count floats; a
   * 4-float default fills every element. For tables (a preset's pairs). */
  count?: number
}

export type ParamSchema = Record<string, ParamDef>

/** The live object a schema exposes. Vectors and colours are arrays of
 * floats (colours [r,g,b,a], sRGB-encoded, unpremultiplied); a colour also
 * accepts a hex string on assignment (`Object.assign(p, { tint: '#f00' })`). */
export type ParamValues<S extends ParamSchema> = {
  -readonly [K in keyof S]: ParamValue<S[K]['type']>
}

/** number for f32, i32 and u32, boolean for bool, number[] otherwise. */
export type ParamValue<T extends ParamType> = T extends 'f32' | 'i32' | 'u32'
  ? number
  : T extends 'bool'
    ? boolean
    : number[]

interface Field {
  name: string
  type: ParamType
  /** Float offset into the packed block. */
  offset: number
  /** Components (all elements, for an array). */
  n: number
  /** Elements: 1 unless an array. */
  count: number
}

// bool is a u32 (0 or 1): WGSL has no bool in uniform buffers.
const SCHEMA: Record<ParamType, d.AnyWgslData> = {
  f32: d.f32,
  i32: d.i32,
  u32: d.u32,
  bool: d.u32,
  vec2: d.vec2f,
  vec3: d.vec3f,
  vec4: d.vec4f,
  color: d.vec4f
}
const COMPONENTS: Record<ParamType, number> = {
  f32: 1,
  i32: 1,
  u32: 1,
  bool: 1,
  vec2: 2,
  vec3: 3,
  vec4: 4,
  color: 4
}

const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/

/** '#rgb', '#rgba', '#rrggbb', '#rrggbbaa' → [r,g,b,a] in 0..1. */
export function parseHex(hex: string): number[] | null {
  const m = /^#([0-9a-f]{3,8})$/i.exec(hex.trim())
  const h = m?.[1]
  if (!h || ![3, 4, 6, 8].includes(h.length)) {
    return null
  }
  const short = h.length <= 4
  const out: number[] = []
  for (let i = 0; i < (short ? h.length : h.length / 2); i++) {
    const s = short ? (h[i] ?? '0').repeat(2) : h.slice(i * 2, i * 2 + 2)
    out.push(Number.parseInt(s, 16) / 255)
  }
  if (out.length === 3) {
    out.push(1)
  }
  return out
}

/** A scalar as its type stores it: ints rounded (u32 not below 0), bool
 * as 1 or 0 (a number counts as true from 0.5, so a tween flips half
 * way). */
function scalar(type: ParamType, v: number): number {
  switch (type) {
    case 'i32':
      return Math.round(v)
    case 'u32':
      return Math.max(0, Math.round(v))
    case 'bool':
      return v >= 0.5 ? 1 : 0
    default:
      return v
  }
}

function toComponents(type: ParamType, v: unknown, count = 1): number[] | null {
  const n = COMPONENTS[type] * count
  if (typeof v === 'boolean') {
    return n === 1 ? [v ? 1 : 0] : null
  }
  if (count > 1 && Array.isArray(v) && v.length === COMPONENTS[type]) {
    // One element's default, repeated.
    return Array.from({ length: n }, (_, i) => Number(v[i % v.length]))
  }
  if (type === 'color' && typeof v === 'string') {
    return parseHex(v)
  }
  if (typeof v === 'number') {
    return n === 1 ? [scalar(type, v)] : null
  }
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    const a = Array.from(v as ArrayLike<number>, Number)
    if (type === 'color' && a.length === 3) {
      a.push(1)
    }
    return a.length === n ? a : null
  }
  return null
}

export interface ParamBlock<S extends ParamSchema> {
  readonly values: ParamValues<S>
  /** The schema the block was made from (names, types, ranges: what a
   * tuning UI builds its controls from). */
  readonly schema: S
  /** `struct Params { ... }` in WGSL. */
  readonly wgsl: string
  /** Size of the uniform block, bytes (a multiple of 16). */
  readonly byteSize: number
  /** True after a write until pack(). */
  dirty: boolean
  /** The packed block (re-packed when dirty). */
  pack(): Float32Array
}

/**
 * Build the parameter block for `schema`. `onWrite` runs on every write
 * that changes a value (including element writes on vector arrays).
 * Throws on a name that isn't a WGSL identifier or a default that doesn't
 * fit its type.
 */
export function createParams<S extends ParamSchema>(
  schema: S,
  onWrite: () => void
): ParamBlock<S> {
  const props: Record<string, d.AnyWgslData> = {}
  for (const [name, def] of Object.entries(schema)) {
    if (!IDENT.test(name)) {
      throw new Error(
        `[compositor-gpu/fx] param name '${name}' is not a WGSL identifier`
      )
    }
    const count = def.count ?? 1
    if (
      count !== 1 &&
      (def.type !== 'vec4' || !Number.isInteger(count) || count < 1)
    ) {
      throw new Error(
        `[compositor-gpu/fx] param '${name}': count needs type 'vec4' and a positive integer`
      )
    }
    props[name] = count > 1 ? d.arrayOf(d.vec4f, count) : SCHEMA[def.type]
  }
  if (Object.keys(props).length === 0) {
    props._unused = d.f32
  }
  // The struct's layout (WGSL uniform rules) is TypeGPU's.
  const struct = d.struct(props).$name('Params')
  const at = floatOffsets(struct)
  const fields: Field[] = Object.entries(schema).map(([name, def]) => ({
    name,
    type: def.type,
    offset: at[name] ?? 0,
    n: COMPONENTS[def.type] * (def.count ?? 1),
    count: def.count ?? 1
  }))
  // The binding is padded to 16 so an empty schema still has a valid
  // buffer.
  const byteSize = Math.max(16, Math.ceil(d.sizeOf(struct) / 16) * 16)
  const data = new Float32Array(byteSize / 4)
  // i32, u32 and bool fields are written as integers into the same bytes.
  const ints = new Int32Array(data.buffer)
  const uints = new Uint32Array(data.buffer)
  const wgsl = structWgsl(struct)

  const block = {
    values: {} as ParamValues<S>,
    schema,
    wgsl,
    byteSize,
    dirty: true,
    pack(): Float32Array {
      if (block.dirty) {
        for (const f of fields) {
          const v = store[f.name]
          if (typeof v === 'number') {
            if (f.type === 'i32') {
              ints[f.offset] = v
            } else if (f.type === 'u32' || f.type === 'bool') {
              uints[f.offset] = v
            } else {
              data[f.offset] = v
            }
          } else if (v) {
            for (let i = 0; i < f.n; i++) {
              data[f.offset + i] = v.raw[i] ?? 0
            }
          }
        }
        block.dirty = false
      }
      return data
    }
  }
  const touch = (): void => {
    block.dirty = true
    onWrite()
  }

  interface Vec {
    raw: number[]
    proxy: number[]
  }
  const store: Record<string, number | Vec> = {}
  const extra: Record<string | symbol, unknown> = {}
  const byName = new Map(fields.map((f) => [f.name, f]))

  const makeVec = (raw: number[]): Vec => {
    // Element writes (`params.tint[3] = 0.5`, or a tween addressing
    // indices) mark dirty too; other keys (a tween library's cache) pass
    // through untouched.
    const proxy = new Proxy(raw, {
      set(target, key, value) {
        if (typeof key === 'string' && /^\d+$/.test(key)) {
          const i = Number(key)
          if (i >= target.length) {
            return true
          }
          const v = Number(value)
          if (target[i] !== v) {
            target[i] = v
            touch()
          }
          return true
        }
        return Reflect.set(target, key, value)
      }
    })
    return { raw, proxy }
  }

  for (const f of fields) {
    const def = schema[f.name] as ParamDef
    const c = toComponents(f.type, def.default, f.count)
    if (!c) {
      throw new Error(
        `[compositor-gpu/fx] param '${f.name}': default doesn't fit ${f.type}`
      )
    }
    store[f.name] = f.n === 1 ? (c[0] ?? 0) : makeVec(c)
  }

  block.values = new Proxy({} as ParamValues<S>, {
    get(_t, key) {
      if (typeof key === 'string' && byName.has(key)) {
        const v = store[key]
        if (byName.get(key)?.type === 'bool') {
          return v === 1
        }
        return typeof v === 'number' ? v : v?.proxy
      }
      return extra[key]
    },
    set(_t, key, value) {
      const f = typeof key === 'string' ? byName.get(key) : undefined
      if (!f) {
        extra[key] = value
        return true
      }
      const c = toComponents(f.type, value, f.count)
      if (!c) {
        return true
      }
      const cur = store[f.name]
      if (typeof cur === 'number') {
        const v = c[0] ?? 0
        if (v !== cur) {
          store[f.name] = v
          touch()
        }
      } else if (cur) {
        let changed = false
        for (let i = 0; i < f.n; i++) {
          const v = c[i] ?? 0
          if (cur.raw[i] !== v) {
            cur.raw[i] = v
            changed = true
          }
        }
        if (changed) {
          touch()
        }
      }
      return true
    },
    has(_t, key) {
      return (typeof key === 'string' && byName.has(key)) || key in extra
    },
    ownKeys() {
      return [...byName.keys(), ...Reflect.ownKeys(extra)]
    },
    getOwnPropertyDescriptor(_t, key) {
      if (typeof key === 'string' && byName.has(key)) {
        return {
          enumerable: true,
          configurable: true,
          writable: true,
          value: block.values[key as keyof S]
        }
      }
      return key in extra
        ? {
            enumerable: true,
            configurable: true,
            writable: true,
            value: extra[key]
          }
        : undefined
    }
  })
  return block
}
