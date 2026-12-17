/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, relative, resolve } from 'node:path'
import { type Plugin, parseAst, type ViteDevServer } from 'vite'
import { parseConfig } from '../editor/file'
import { hostTags, nameTag, tagSources } from './jsx'
import {
  CONFIG_ENDPOINT,
  CONFIG_HEADER,
  type ConfigReply,
  NAME_ENDPOINT
} from './protocol'

// compositor-gpu/vite: lets the on-page editor (docs/EDITOR.md) read and
// write the config file a page names (`applyConfig(fx, config, { file })`)
// while `vite dev` runs, so saving needs no file picker and can't land in
// the wrong file. Dev server only: a build has no endpoint.
//
//   GET  /__compositor-gpu/config?file=src/fx/fx.config.json
//   PUT  /__compositor-gpu/config?file=src/fx/fx.config.json  (the text)
//
// Only .json files under the root, outside node_modules, and only from
// the dev server's own origin with the x-compositor-gpu header.

export { CONFIG_ENDPOINT } from './protocol'

export interface ConfigWriterOptions {
  /** Files are named relative to this (default: Vite's root). */
  root?: string
  /** Tag host JSX elements with their source line in dev
   * (`data-gpu-src`), so the editor can name an element in its JSX
   * (default true). Put the plugin before plugins that rewrite JSX
   * modules (a router's code splitting): a module whose code isn't its
   * file's text by the time this sees it isn't tagged. */
  locate?: boolean
}

/** Where `file` is, or null when it's not one the editor may touch:
 * under the root, outside node_modules, with extension `ext`. */
export function resolveConfigFile(
  root: string,
  file: string,
  ext: RegExp = /\.json$/
): string | null {
  const abs = resolve(root, file.replace(/^\/+/, ''))
  const rel = relative(root, abs)
  if (
    !rel ||
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    !ext.test(abs) ||
    rel.split(/[\\/]/).includes('node_modules')
  ) {
    return null
  }
  return abs
}

const JSX_FILE = /\.[jt]sx$/

const langOf = (file: string): 'jsx' | 'tsx' =>
  file.endsWith('.tsx') ? 'tsx' : 'jsx'

const tagsOf = (code: string, file: string) =>
  hostTags(code, parseAst(code, { lang: langOf(file) }))

const MAX_BYTES = 1 << 20

const body = (req: IncomingMessage): Promise<string> =>
  new Promise((done, fail) => {
    const parts: Buffer[] = []
    let n = 0
    req.on('data', (b: Buffer) => {
      n += b.length
      if (n > MAX_BYTES) {
        fail(new Error('too large'))
        req.destroy()
      } else {
        parts.push(b)
      }
    })
    req.on('end', () => done(Buffer.concat(parts).toString('utf8')))
    req.on('error', fail)
  })

const send = (
  res: ServerResponse,
  status: number,
  r: Omit<ConfigReply, 'plugin'>
): void => {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify({ plugin: 'compositor-gpu', ...r }))
}

const importedBy = (server: ViteDevServer, abs: string): boolean =>
  (server.moduleGraph.getModulesByFile(abs)?.size ?? 0) > 0

/** The dev-server endpoint the editor saves through. */
export function configWriter(opts: ConfigWriterOptions = {}): Plugin {
  let root = process.cwd()
  const locate = opts.locate ?? true
  return {
    name: 'compositor-gpu:config-writer',
    apply: 'serve',
    enforce: 'pre',
    configResolved(c) {
      root = resolve(opts.root ?? c.root)
    },
    transform(code, id, o) {
      // Client modules only: a server render with the tags would differ
      // from the client's.
      if (!locate || o?.ssr) {
        return null
      }
      const file = id.split('?')[0] ?? id
      if (!JSX_FILE.test(file) || !resolveConfigFile(root, file, JSX_FILE)) {
        return null
      }
      // A module derived from the file (a query id) is tagged only while
      // its code is still the file's: the positions must be the file's.
      if (file !== id) {
        try {
          if (readFileSync(file, 'utf8') !== code) {
            return null
          }
        } catch {
          return null
        }
      }
      try {
        const path = relative(root, file).split('\\').join('/')
        return tagSources(code, tagsOf(code, file), path)
      } catch {
        return null
      }
    },
    configureServer(server) {
      server.middlewares.use(NAME_ENDPOINT, (req, res) => {
        void (async () => {
          const origin = req.headers.origin
          if (
            req.method !== 'POST' ||
            req.headers[CONFIG_HEADER] !== '1' ||
            (origin && new URL(origin).host !== req.headers.host)
          ) {
            send(res, 403, { ok: false, error: 'not from the page' })
            return
          }
          const q = new URL(req.url ?? '', 'http://x').searchParams
          const src = q.get('src') ?? ''
          const name = q.get('name') ?? ''
          const m = /^(.+):(\d+):(\d+)$/.exec(src)
          const abs = m ? resolveConfigFile(root, m[1] ?? '', JSX_FILE) : null
          if (!m || !abs || !/^[A-Za-z][\w-]{0,63}$/.test(name)) {
            send(res, 400, { ok: false, error: `can't name ${src}` })
            return
          }
          try {
            const code = await readFile(abs, 'utf8')
            const r = nameTag(
              code,
              tagsOf(code, abs),
              Number(m[2]),
              Number(m[3]),
              name
            )
            if ('error' in r) {
              send(res, 409, { ok: false, error: r.error })
              return
            }
            if (r.code !== code) {
              await writeFile(abs, r.code)
            }
            send(res, 200, { ok: true })
          } catch (e) {
            send(res, 400, { ok: false, error: (e as Error).message })
          }
        })()
      })
      server.middlewares.use(CONFIG_ENDPOINT, (req, res) => {
        void (async () => {
          const origin = req.headers.origin
          if (
            req.headers[CONFIG_HEADER] !== '1' ||
            (origin && new URL(origin).host !== req.headers.host)
          ) {
            send(res, 403, { ok: false, error: 'not from the page' })
            return
          }
          const q = new URL(req.url ?? '', 'http://x').searchParams
          const file = q.get('file') ?? ''
          const abs = resolveConfigFile(root, file)
          if (!abs) {
            send(res, 400, { ok: false, error: `can't write ${file}` })
            return
          }
          try {
            if (req.method === 'GET') {
              const text = await readFile(abs, 'utf8')
              send(res, 200, {
                ok: true,
                text,
                imported: importedBy(server, abs)
              })
            } else if (req.method === 'PUT') {
              const text = await body(req)
              parseConfig(text)
              await writeFile(abs, text)
              send(res, 200, { ok: true, imported: importedBy(server, abs) })
            } else {
              send(res, 405, { ok: false, error: req.method ?? '' })
            }
          } catch (e) {
            const err = e as NodeJS.ErrnoException
            send(res, err.code === 'ENOENT' ? 404 : 400, {
              ok: false,
              error: err.code === 'ENOENT' ? `no ${file}` : err.message
            })
          }
        })()
      })
    }
  }
}
