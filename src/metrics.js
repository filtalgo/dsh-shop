import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { resolveDataDir } from './state.js'

/** How many samples stay on disk; enough for p50/p95 without growing without bound. */
const MAX_SAMPLES = 200

/**
 * Small non-secret operation log used to verify the latency budget.
 *
 * Records only operation name, duration, outcome flag, and time — never SKUs, titles,
 * member ids, or tokens. The file lives next to the conversation state and is safe to read.
 */
export function createMetricsStore({ file } = {}) {
  const target = file || path.join(resolveDataDir(), 'metrics.json')
  let cache = null

  function load() {
    if (cache) return cache
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf8'))
      cache = Array.isArray(parsed && parsed.samples) ? parsed : { samples: [] }
    } catch {
      cache = { samples: [] }
    }
    return cache
  }

  /** Append one sample, keeping the newest {@link MAX_SAMPLES}. */
  function record(sample) {
    const value = load()
    const entry = {
      op: typeof sample.op === 'string' ? sample.op.slice(0, 32) : 'unknown',
      ms: Number.isFinite(sample.ms) ? Math.max(0, Math.round(sample.ms)) : 0,
      ok: sample.ok === true,
      at: Number.isFinite(sample.at) ? sample.at : 0,
    }
    const samples = [...value.samples, entry].slice(-MAX_SAMPLES)
    cache = { samples }
    try {
      mkdirSync(path.dirname(target), { recursive: true })
      const temporary = `${target}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify(cache), 'utf8')
      renameSync(temporary, target)
    } catch {
      // Metrics are best-effort; a read-only profile must not break a command.
    }
  }

  /** Current samples, newest last. */
  function read() {
    return load().samples.slice()
  }

  return { record, read, file: target }
}
