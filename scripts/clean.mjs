/**
 * Remove build output before a rebuild.
 *
 * `tsc` only writes; it never deletes. Without this step a renamed/removed
 * source file left its old `lib/*.js` behind (published via `files: ["lib"]`),
 * and a failed build left `.client-build` modules that the next
 * `build-client.mjs` `readdir` happily bundled into the client.
 */
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
await rm(join(root, 'lib'), { recursive: true, force: true })
await rm(join(root, '.client-build'), { recursive: true, force: true })
