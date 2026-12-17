// The editor's element tree (docs/EDITOR.md, E7), without the DOM:
// nodes nested by their nearest listed ancestor, and filtering that
// keeps the ancestors of what matches.

export interface TreeItem<T> {
  node: T
  kids: TreeItem<T>[]
}

/** Nest `nodes` (in document order) under the nearest ancestor that is
 * also in `nodes`; `parentOf` steps up one level. */
export function nest<T>(
  nodes: readonly T[],
  parentOf: (n: T) => T | null
): TreeItem<T>[] {
  const items = new Map<T, TreeItem<T>>()
  for (const n of nodes) {
    items.set(n, { node: n, kids: [] })
  }
  const roots: TreeItem<T>[] = []
  for (const n of nodes) {
    const it = items.get(n) as TreeItem<T>
    let p = parentOf(n)
    while (p !== null && !items.has(p)) {
      p = parentOf(p)
    }
    const parent = p === null ? undefined : items.get(p)
    if (parent) {
      parent.kids.push(it)
    } else {
      roots.push(it)
    }
  }
  return roots
}

/** The items that `keep`, with their ancestors (and none of the other
 * descendants of a kept item unless they match too). */
export function filterTree<T>(
  items: readonly TreeItem<T>[],
  keep: (n: T) => boolean
): TreeItem<T>[] {
  const out: TreeItem<T>[] = []
  for (const it of items) {
    const kids = filterTree(it.kids, keep)
    if (kids.length || keep(it.node)) {
      out.push({ node: it.node, kids })
    }
  }
  return out
}

/** Every node of `items`, depth first, with its depth. */
export function flatten<T>(
  items: readonly TreeItem<T>[],
  open: (n: T) => boolean,
  depth = 0,
  out: { node: T; depth: number; kids: number }[] = []
): { node: T; depth: number; kids: number }[] {
  for (const it of items) {
    out.push({ node: it.node, depth, kids: it.kids.length })
    if (it.kids.length && open(it.node)) {
      flatten(it.kids, open, depth + 1, out)
    }
  }
  return out
}
