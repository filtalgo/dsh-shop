/**
 * Opt-in latency trace for the Host half.
 *
 * Enabled with `DSH_SHOP_TIMING=1`; writes one JSON line per mark to
 * `~/.dsh/dsh-shop/timing.jsonl` (same directory as the plugin state). Off by default, never
 * throws, and never touches the command result: it exists only for the latency work.
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

import { resolveDataDir } from '../state.js'

const enabled = process.env.DSH_SHOP_TIMING === '1'

export function timingEnabled() {
  return enabled
}

export function timing(label, data = {}) {
  if (!enabled) return
  try {
    const directory = resolveDataDir()
    mkdirSync(directory, { recursive: true })
    appendFileSync(path.join(directory, 'timing.jsonl'), `${JSON.stringify({ at: Date.now(), label, ...data })}\n`, 'utf8')
  } catch {
    /* timing must never break the operation */
  }
}
