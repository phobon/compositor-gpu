import type { FxConfig } from '../fx/config'
import {
  CONFIG_ENDPOINT,
  CONFIG_HEADER,
  type ConfigReply,
  NAME_ENDPOINT
} from '../vite/protocol'
import { parseConfig, serialize } from './file'

// The page's config file through the dev server (compositor-gpu/vite):
// null from either call means the plugin isn't there.

const call = async (
  file: string,
  init: RequestInit = {}
): Promise<ConfigReply | null> => {
  try {
    const r = await fetch(
      `${CONFIG_ENDPOINT}?file=${encodeURIComponent(file)}`,
      { ...init, cache: 'no-store', headers: { [CONFIG_HEADER]: '1' } }
    )
    if (!r.headers.get('content-type')?.includes('json')) {
      return null
    }
    const j = (await r.json()) as ConfigReply
    return j?.plugin === 'compositor-gpu' ? j : null
  } catch {
    return null
  }
}

export interface DevRead {
  /** Null when the file is missing or isn't a config (`error`). */
  config: FxConfig | null
  imported: boolean
  error?: string
}

export async function devRead(file: string): Promise<DevRead | null> {
  const r = await call(file)
  if (!r) {
    return null
  }
  if (!r.ok || r.text === undefined) {
    return { config: null, imported: false, error: r.error }
  }
  try {
    return { config: parseConfig(r.text), imported: !!r.imported }
  } catch (e) {
    return { config: null, imported: !!r.imported, error: (e as Error).message }
  }
}

/** Write `data-fx="name"` into the JSX element at `src`. */
export async function devName(
  src: string,
  name: string
): Promise<ConfigReply | null> {
  try {
    const r = await fetch(
      `${NAME_ENDPOINT}?src=${encodeURIComponent(src)}&name=${encodeURIComponent(name)}`,
      { method: 'POST', cache: 'no-store', headers: { [CONFIG_HEADER]: '1' } }
    )
    if (!r.headers.get('content-type')?.includes('json')) {
      return null
    }
    const j = (await r.json()) as ConfigReply
    return j?.plugin === 'compositor-gpu' ? j : null
  } catch {
    return null
  }
}

export async function devWrite(
  file: string,
  c: FxConfig
): Promise<ConfigReply | null> {
  return call(file, { method: 'PUT', body: serialize(c) })
}
