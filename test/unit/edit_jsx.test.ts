// compositor-gpu/vite's JSX side (src/vite/jsx.ts): host tags, the
// data-gpu-src tags and their source map, naming a tag.
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAst } from 'vite'
import { attrQuote, hostTags, nameTag, tagSources } from '../../src/vite/jsx'

const SRC = `import { Card } from './card'

export function Tile({ order, src }: { order: number; src: string }) {
  return (
    <li data-fx={order === 0 ? 'a' : 'b'} className='tile'>
      <Card>
        <img src={src} alt='' />
      </Card>
      <p data-fx='caption'>Gravitics</p>
    </li>
  )
}
`

const tags = () => hostTags(SRC, parseAst(SRC, { lang: 'tsx' }))

test('host tags only, with their line, column and data-fx', () => {
  const t = tags()
  assert.deepEqual(
    t.map((x) => [x.line, x.col, x.fx ?? null]),
    [
      [5, 4, true],
      [7, 8, null],
      [9, 6, 'caption']
    ]
  )
})

/** Decode a mappings string into [genLine, genCol, srcLine, srcCol]. */
function decode(m: string): number[][] {
  const B = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const out: number[][] = []
  let sl = 0
  let sc = 0
  m.split(';').forEach((line, gl) => {
    let gc = 0
    for (const seg of line.split(',').filter(Boolean)) {
      const v: number[] = []
      let n = 0
      let sh = 0
      for (const ch of seg) {
        const d = B.indexOf(ch)
        n += (d & 31) << sh
        if (d & 32) {
          sh += 5
        } else {
          v.push(n & 1 ? -(n >> 1) : n >> 1)
          n = 0
          sh = 0
        }
      }
      gc += v[0] as number
      sl += v[2] as number
      sc += v[3] as number
      out.push([gl, gc, sl, sc])
    }
  })
  return out
}

test('tags each host element; the map points shifted text back', () => {
  const r = tagSources(SRC, tags(), 'src/tile.tsx')
  assert.ok(r)
  assert.match(r.code, /<img data-gpu-src="src\/tile.tsx:7:8" src=\{src\}/)
  assert.match(r.code, /<li data-gpu-src="src\/tile.tsx:5:4" data-fx=/)
  // `src={src}` on line 7 sits after the insertion: its generated column
  // maps back to its original one.
  const genLine = r.code.split('\n')[6] as string
  const origLine = SRC.split('\n')[6] as string
  const g = genLine.indexOf('src={src}')
  const o = origLine.indexOf('src={src}')
  const seg = decode(r.map.mappings).find((s) => s[0] === 6 && s[1] === g)
  assert.deepEqual(seg, [6, g, 6, o])
})

test('names a tag in the file’s quote style, or says why not', () => {
  const t = tags()
  const r = nameTag(SRC, t, 7, 8, 'tile-image')
  assert.ok('code' in r)
  assert.match(r.code, /<img data-fx='tile-image' src=\{src\}/)
  assert.deepEqual(nameTag(SRC, t, 9, 6, 'caption'), { code: SRC })
  assert.ok('error' in nameTag(SRC, t, 9, 6, 'other'))
  assert.ok('error' in nameTag(SRC, t, 5, 4, 'x'))
  assert.ok('error' in nameTag(SRC, t, 3, 0, 'x'))
  assert.equal(attrQuote('<a href="x" b="y" c=\'z\'>'), '"')
})
