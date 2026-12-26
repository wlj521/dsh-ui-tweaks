/**
 * Shared, defensive access to the profile patch file (`cordis.patch.yml`).
 *
 * The search-provider sync used to re-implement "read → parse → temp file →
 * rename" inline. That hand-written path shared the same two flaws:
 *
 * - `yaml.parseDocument()` does NOT throw on malformed YAML — it reports the
 *   problems in `doc.errors` and returns a (partial) document. Treating that
 *   document as "not a sequence, therefore empty" and writing it back erased
 *   the user's whole patch file (every other plugin override included).
 * - the temp file name was fixed (`<path>.<pid>.tmp`), so two concurrent
 *   writers in one process collided, and a failed write left the temp behind.
 *
 * Every writer goes through this module: an invalid patch file is refused
 * (never "repaired" by emptying it), read-modify-write is serialized per path,
 * and the temp file has a unique name and is cleaned up on failure.
 * @module dsh-ui-tweaks/patch-file
 */

import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { Document, YAMLSeq, parseDocument } from 'yaml'

/** Human-readable message for an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Per-path promise tails that serialize read-modify-write cycles. */
const tails = new Map<string, Promise<unknown>>()

/**
 * Run `task` with exclusive (in-process) access to `path`.
 * Concurrent callers queue behind each other; a rejection still releases the
 * queue for the next waiter.
 */
export async function withFileLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(path) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(task)
  const tail = run.catch(() => undefined)
  tails.set(path, tail)
  void tail.then(() => {
    if (tails.get(path) === tail) tails.delete(path)
  })
  return run
}

/** Options for {@link writeFileAtomic}. */
export interface WriteFileOptions {
  /** Permission bits the replacement file must carry (e.g. `0o600` for credentials). */
  readonly mode?: number
}

/**
 * Write `text` to `path` via a uniquely-named temp file + rename.
 * The temp file is removed when the rename fails. When `options.mode` is set
 * the temp file is created with those permission bits, so replacing a
 * restricted file (such as the credentials center) never widens its access.
 */
export async function writeFileAtomic(path: string, text: string, options: WriteFileOptions = {}): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    await writeFile(tmp, text, {
      encoding: 'utf8',
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    })
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Load the profile patch file for a read-modify-write edit.
 *
 * - ENOENT yields an empty sequence (first run).
 * - Malformed YAML or a non-sequence root is refused with an explicit error,
 *   because writing the "recovered" empty document would destroy the user's
 *   hand-written patch.
 */
export async function loadPatchDocument(path: string): Promise<Document> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const doc = new Document([])
      doc.contents = doc.createNode([])
      return doc
    }
    throw new Error(`failed to read profile patch file: ${messageOf(error)}`)
  }
  const doc: Document = parseDocument(text) as Document
  if (doc.errors.length > 0) {
    const first = doc.errors[0]
    throw new Error(
      `profile patch file is not valid YAML (${doc.errors.length} error(s)); refusing to overwrite it: ${first?.message ?? 'unknown error'}`,
    )
  }
  if (doc.contents === null) {
    // Empty file (or comments only): an empty patch sequence is the right shape.
    doc.contents = doc.createNode([])
  } else if (!(doc.contents instanceof YAMLSeq)) {
    throw new Error('profile patch file top-level value is not a YAML sequence; refusing to overwrite it')
  }
  return doc
}

/**
 * Serialized read-modify-write of the profile patch file. `mutate` may throw to
 * abort without writing.
 */
export async function updatePatchDocument(path: string, mutate: (doc: Document) => void): Promise<void> {
  await withFileLock(path, async () => {
    const doc = await loadPatchDocument(path)
    mutate(doc)
    try {
      await writeFileAtomic(path, doc.toString())
    } catch (error) {
      throw new Error(`failed to write profile patch file: ${messageOf(error)}`)
    }
  })
}
