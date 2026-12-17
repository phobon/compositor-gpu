// The JSX side of compositor-gpu/vite (docs/EDITOR.md, E9), with no
// Node or Vite: finding host elements' opening tags in a parsed module,
// tagging each with its source line (`data-gpu-src`, and a source map
// for the shifted columns), and writing a `data-fx` name into one.

/** An opening tag of a host element (`<img …>`, not `<Card …>`). */
export interface HostTag {
  /** Offsets: the `<`, and the end of the tag name. */
  start: number
  nameEnd: number
  line: number
  col: number
  /** Its `data-fx`: a string literal's value, true for an expression. */
  fx?: string | true
}

interface AstNode {
  type?: string
  start?: number
  end?: number
  [k: string]: unknown
}

/** 1-based line and 0-based column of each offset. */
function lineStarts(code: string): number[] {
  const out = [0]
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) {
      out.push(i + 1)
    }
  }
  return out
}

function position(starts: number[], offset: number): [number, number] {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if ((starts[mid] as number) <= offset) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return [lo + 1, offset - (starts[lo] as number)]
}

/** Every host element's opening tag in `ast` (an ESTree with JSX and
 * `start` / `end` offsets, as oxc's), in source order. */
export function hostTags(code: string, ast: unknown): HostTag[] {
  const starts = lineStarts(code)
  const out: HostTag[] = []
  const visit = (n: unknown): void => {
    if (!n || typeof n !== 'object') {
      return
    }
    if (Array.isArray(n)) {
      for (const x of n) {
        visit(x)
      }
      return
    }
    const node = n as AstNode
    if (node.type === 'JSXOpeningElement') {
      const name = node.name as AstNode & { name?: string }
      if (
        name?.type === 'JSXIdentifier' &&
        typeof name.name === 'string' &&
        /^[a-z]/.test(name.name) &&
        typeof node.start === 'number' &&
        typeof name.end === 'number'
      ) {
        const [line, col] = position(starts, node.start)
        const tag: HostTag = { start: node.start, nameEnd: name.end, line, col }
        for (const a of (node.attributes as AstNode[]) ?? []) {
          const an = a.name as AstNode & { name?: string }
          if (a.type === 'JSXAttribute' && an?.name === 'data-fx') {
            const v = a.value as AstNode & { value?: unknown }
            tag.fx =
              v?.type === 'Literal' && typeof v.value === 'string'
                ? v.value
                : true
          }
        }
        out.push(tag)
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k !== 'type' && v && typeof v === 'object') {
        visit(v)
      }
    }
  }
  visit(ast)
  return out.sort((a, b) => a.start - b.start)
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) | 1 : n << 1
  let out = ''
  do {
    let d = v & 31
    v >>>= 5
    if (v > 0) {
      d |= 32
    }
    out += B64[d]
  } while (v > 0)
  return out
}

export interface SourceMap {
  version: 3
  sources: string[]
  sourcesContent: string[]
  names: string[]
  mappings: string
}

/**
 * `code` with `text` inserted at each offset (none on a line break), and
 * a source map back to `code`: a segment at each line's start, after
 * each run of spaces and at each insertion, so columns stay close.
 */
export function insertWithMap(
  code: string,
  inserts: readonly { at: number; text: string }[],
  source: string
): { code: string; map: SourceMap } {
  const sorted = [...inserts].sort((a, b) => a.at - b.at)
  let out = ''
  let from = 0
  for (const ins of sorted) {
    out += code.slice(from, ins.at) + ins.text
    from = ins.at
  }
  out += code.slice(from)
  const starts = lineStarts(code)
  const lines: string[] = []
  let k = 0
  let prevLine = 0
  let prevCol = 0
  for (let l = 0; l < starts.length; l++) {
    const s = starts[l] as number
    const e =
      l + 1 < starts.length ? (starts[l + 1] as number) - 1 : code.length
    const segs: string[] = []
    let shift = 0
    let genPrev = 0
    for (let c = s; c <= e; c++) {
      let inserted = false
      while (k < sorted.length && (sorted[k] as { at: number }).at === c) {
        shift += (sorted[k] as { text: string }).text.length
        k++
        inserted = true
      }
      const ch = code.charCodeAt(c)
      const prev = c > s ? code.charCodeAt(c - 1) : 32
      const boundary =
        c === s ||
        inserted ||
        ((prev === 32 || prev === 9) && ch !== 32 && ch !== 9)
      if (boundary && c < e) {
        const gen = c - s + shift
        segs.push(
          vlq(gen - genPrev) + vlq(0) + vlq(l - prevLine) + vlq(c - s - prevCol)
        )
        genPrev = gen
        prevLine = l
        prevCol = c - s
      }
    }
    lines.push(segs.join(','))
  }
  return {
    code: out,
    map: {
      version: 3,
      sources: [source],
      sourcesContent: [code],
      names: [],
      mappings: lines.join(';')
    }
  }
}

/** `code` with each host tag given `data-gpu-src="path:line:col"`. */
export function tagSources(
  code: string,
  tags: readonly HostTag[],
  path: string
): { code: string; map: SourceMap } | null {
  if (!tags.length) {
    return null
  }
  return insertWithMap(
    code,
    tags.map((t) => ({
      at: t.nameEnd,
      text: ` data-gpu-src="${path}:${t.line}:${t.col}"`
    })),
    path
  )
}

/** Quote JSX attributes the way the file mostly does. */
export function attrQuote(code: string): '"' | "'" {
  const single = code.match(/\s[\w-]+='/g)?.length ?? 0
  const double = code.match(/\s[\w-]+="/g)?.length ?? 0
  return single > double ? "'" : '"'
}

/**
 * `code` with `data-fx="name"` on the host tag at `line:col`, or why
 * not: no tag there (the file changed), or it has a `data-fx` already
 * (the same name is fine).
 */
export function nameTag(
  code: string,
  tags: readonly HostTag[],
  line: number,
  col: number,
  name: string
): { code: string } | { error: string } {
  const t = tags.find((x) => x.line === line && x.col === col)
  if (!t) {
    return { error: `no element at ${line}:${col} (the file changed?)` }
  }
  if (t.fx === name) {
    return { code }
  }
  if (t.fx !== undefined) {
    return {
      error:
        t.fx === true
          ? 'its data-fx is an expression'
          : `it is data-fx="${t.fx}" already`
    }
  }
  const q = attrQuote(code)
  return {
    code: `${code.slice(0, t.nameEnd)} data-fx=${q}${name}${q}${code.slice(t.nameEnd)}`
  }
}
