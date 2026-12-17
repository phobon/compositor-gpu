// What the editor and the dev-server plugin (compositor-gpu/vite) say to
// each other. No imports: both the browser and Node load it.

/** The endpoint on the dev server's origin. */
export const CONFIG_ENDPOINT = '/__compositor-gpu/config'

/** Sent on every request; the plugin refuses requests without it. */
export const CONFIG_HEADER = 'x-compositor-gpu'

/** Every response's body. */
export interface ConfigReply {
  plugin: 'compositor-gpu'
  ok: boolean
  /** Why not, when !ok. */
  error?: string
  /** The file's text (GET). */
  text?: string
  /** Some module on the page imports the file: false means the page
   * won't see what was written. */
  imported?: boolean
}
