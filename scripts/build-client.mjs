import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'

// DSH STORE's automatic review blocks any runtime file over 256 KB, and the
// assembled bundle is far over, so the shipped lib/client.js is minified.
// DSH_CLIENT_DEV=1 keeps the readable bundle (and its sectioned source map)
// for local debugging.
const PER_FILE_LIMIT = 262_144
const dev = process.env.DSH_CLIENT_DEV === '1'

// Bundles the tsc-compiled client sources (.client-build/*.js) into the single
// browser bundle the DSH ModuleLoader expects: `window.__ModuleLoader__.load`.
// Host package imports (`@deepseek-ai/*`, `react`, ...) stay on the host's
// `require`; local relative imports route through the private module table.
const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const compiledRoot = join(root, '.client-build')
const outputPath = join(root, 'lib', 'client.js')
const compiledFiles = (await readdir(compiledRoot))
  .filter(path => path.endsWith('.js'))
  .sort((a, b) => a.localeCompare(b))

const lines = []
let outputLine = 0
/** How many CSS template constants the regex below actually matched. */
let cssConstantsMinified = 0
function push(chunk) {
  if (lines.length > 0) outputLine += 1
  lines.push(chunk)
  outputLine += chunk.split('\n').length - 1
}

/**
 * Minify CSS template literals while preserving each file's line count, so the
 * sectioned source maps keep the offsets tsc reported. CSS is a runtime
 * stylesheet string; esbuild's JS minifier cannot shrink it itself and the
 * shipped bundle must stay under the 256 KB review limit.
 */
async function minifyCssConstants(source) {
  const pattern = /((?:exports\.|const |var )[A-Za-z0-9_$]+_CSS = `)([\s\S]*?)(`)/gu
  const chunks = []
  let last = 0
  for (const match of source.matchAll(pattern)) {
    cssConstantsMinified += 1
    const css = match[2]
    const newlineCount = (css.match(/\n/gu) ?? []).length
    const minified = (await transform(css, { loader: 'css', minify: true })).code.trim()
    chunks.push(source.slice(last, match.index), match[1], minified, '\n'.repeat(newlineCount), match[3])
    last = match.index + match[0].length
  }
  chunks.push(source.slice(last))
  return chunks.join('')
}

push('window.__ModuleLoader__.load({ id: "dsh-ui-tweaks", factory: (require) => {')
push('var __modules = Object.create(null); var __cache = Object.create(null);')
const sections = []
for (const filename of compiledFiles) {
  const moduleId = `./${filename}`
  const compiledPath = join(compiledRoot, filename)
  const source = await minifyCssConstants(
    (await readFile(compiledPath, 'utf8'))
      .replace(/\n?\/\/# sourceMappingURL=.*$/u, '')
      // Keep host package imports on `require`, but route compiler-emitted local
      // CommonJS imports through the private module table. `__load_` has the
      // same width as `require`, so the sectioned source maps remain aligned.
      .replace(/\brequire(?=\(["']\.\.?\/)/gu, '__load_'),
  )
  push(`__modules[${JSON.stringify(moduleId)}] = function(module, exports, require, __load_) {`)
  sections.push({
    offset: { line: outputLine + 1, column: 0 },
    map: JSON.parse(await readFile(`${compiledPath}.map`, 'utf8')),
  })
  push(source)
  push('};')
}
// The CSS minifier addresses tsc's compiled emit shape (`exports.X_CSS = \`…\``).
// If a TypeScript upgrade changes that shape the regex silently stops
// matching and the bundle grows by ~30 KB. Fail loudly instead.
if (cssConstantsMinified === 0) {
  throw new Error('client build: no CSS template constants matched — tsc emit shape changed?')
}
for (const line of [
  'function __resolve(from, request) {',
  '  if (!request.startsWith(".")) return request;',
  '  var parts = from.slice(2).split("/"); parts.pop();',
  '  for (var part of request.split("/")) { if (part === "." || part === "") continue; if (part === "..") parts.pop(); else parts.push(part); }',
  '  return "./" + parts.join("/");',
  '}',
  'function __load(id) {',
  '  if (__modules[id] === undefined) return require(id);',
  '  if (__cache[id] !== undefined) return __cache[id].exports;',
  '  var module = __cache[id] = { exports: {} };',
  '  __modules[id](module, module.exports, require, function(request) { var resolved = __resolve(id, request); return __modules[resolved] === undefined ? require(request) : __load(resolved); });',
  '  return module.exports;',
  '}',
  'return __load("./index.js"); } });',
  '//# sourceMappingURL=client.js.map',
  '',
]) push(line)
const wrapped = lines.join('\n')

await mkdir(dirname(outputPath), { recursive: true })
if (dev) {
  await writeFile(outputPath, wrapped)
  for (const section of sections) {
    section.map.file = 'client.js'
  }
  await writeFile(`${outputPath}.map`, `${JSON.stringify({ version: 3, file: 'client.js', sections })}\n`)
} else {
  const result = await transform(wrapped, {
    minify: true,
    target: 'es2022',
    charset: 'utf8',
    legalComments: 'none',
    sourcefile: 'client.js',
    logLevel: 'warning',
  })
  const code = result.code.replace(/\n?\/\/# sourceMappingURL=.*$/u, '')
  const bytes = Buffer.byteLength(code) + 1
  // DSH STORE rejects any runtime file above this size. The build used to
  // succeed regardless and the failure only surfaced at upload time.
  if (bytes > PER_FILE_LIMIT) {
    throw new Error(`client bundle is ${bytes} B, over the ${PER_FILE_LIMIT} B DSH STORE per-file limit`)
  }
  // No production sourcemap: `sources: ["client.js"]` pointed at the minified
  // bundle itself (the assembled intermediate is not shipped), so it was
  // unusable in DevTools and just 158 KB of dead weight. Remove a stale one.
  await rm(`${outputPath}.map`, { force: true })
  await writeFile(outputPath, `${code}\n`)
  console.log(`client bundle: ${bytes} bytes minified (limit ${PER_FILE_LIMIT})`)
}
await rm(compiledRoot, { recursive: true, force: true })
