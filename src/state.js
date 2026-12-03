import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Small JSON state file for non-secret plugin data (conversation → Control session mapping).
 *
 * Secrets never live here: guest tokens go to the DSH credentials store. The file is
 * written atomically so a crash cannot leave a half-written mapping behind.
 *
 * Location: the profile directory when the Host exposes it, otherwise the DSH home. The
 * Host process does not receive `DSH_PROFILE_DIR` (that variable is injected into shell
 * tools only), so `DSH_HOME` and `~/.dsh` are the practical anchors — never `%TEMP%`, which
 * can be cleaned between restarts.
 */
export function resolveDataDir(env = process.env, home = os.homedir()) {
  if (env && env.DSH_PROFILE_DIR) return path.join(env.DSH_PROFILE_DIR, '.dsh-shop')
  if (env && env.DSH_HOME) return path.join(env.DSH_HOME, 'dsh-shop')
  return path.join(home, '.dsh', 'dsh-shop')
}

export function createFileStore({ file } = {}) {
  const target = file || path.join(resolveDataDir(), 'state.json')
  let cache = null

  function load() {
    if (cache) return cache
    try {
      const text = readFileSync(target, 'utf8')
      const parsed = JSON.parse(text)
      cache = parsed && typeof parsed === 'object' ? parsed : { conversations: {} }
    } catch {
      cache = { conversations: {} }
    }
    return cache
  }

  async function read() {
    return load()
  }

  async function write(value) {
    cache = value
    const directory = path.dirname(target)
    mkdirSync(directory, { recursive: true })
    const temporary = `${target}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(value), 'utf8')
    renameSync(temporary, target)
  }

  return { read, write, file: target }
}
