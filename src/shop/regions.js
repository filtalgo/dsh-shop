import { gunzipSync } from 'node:zlib'

/**
 * Region tree loaded from `shopping.address.region_selector`.
 *
 * The gateway publishes a `filtmall.region-selector/v1` payload: fixed columns
 * `["id","parent_id","name","level"]`, gzip+base64 rows, root id `"0"`. The decoded rows
 * feed both the address form and the set-default path, which needs `region_id_path` that
 * `address.list` does not return.
 */
const CACHE_TTL_MS = 30 * 60 * 1000
let cache = { at: 0, rows: [] }

function decodeRows(payload) {
  if (!payload || payload.schema !== 'filtmall.region-selector/v1') return []
  if (payload.encoding !== 'gzip+base64') return []
  let text
  try {
    text = gunzipSync(Buffer.from(String(payload.data || ''), 'base64')).toString('utf8')
  } catch {
    return []
  }
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text.split(/\r?\n/).filter(Boolean).map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    }).filter(Boolean)
  }
  const rows = Array.isArray(parsed) ? parsed : []
  return rows.map((row) => {
    if (Array.isArray(row)) {
      return { id: String(row[0]), parentId: String(row[1]), name: String(row[2] ?? ''), level: Number(row[3]) || 0 }
    }
    return {
      id: String(row.id),
      parentId: String(row.parent_id ?? row.parentId ?? ''),
      name: String(row.name ?? ''),
      level: Number(row.level) || 0,
    }
  }).filter((row) => row.id && row.name && row.parentId)
}

/** Test seam: forget the cached tree. */
export function resetRegionCache() {
  cache = { at: 0, rows: [] }
}

/** Load (and cache) the region rows. Returns [] when the selector is unavailable. */
export async function loadRegionRows(gateway, accessToken, { now = Date.now, timeoutMs = 15_000 } = {}) {
  if (cache.rows.length && now() - cache.at < CACHE_TTL_MS) return cache.rows
  try {
    const payload = await gateway.callTool('shopping.address.region_selector', {}, { accessToken, timeoutMs })
    const rows = decodeRows(payload)
    if (rows.length) cache = { at: now(), rows }
    return rows
  } catch {
    // Selector down or malformed: callers fall back to a human-readable message.
    return []
  }
}

/** Children of one region node, sorted by name. */
export function childrenOf(rows, parentId = '0') {
  return rows
    .filter((row) => row.parentId === String(parentId))
    .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
}

/**
 * Resolve a display path such as `北京市 北京市 昌平区` into ids.
 *
 * The mall stores both paths comma-separated and validates that names and ids line up.
 * Names are matched level by level from the selector rows; up to four levels are kept
 * (province / city / district / street).
 *
 * @returns {{ regionPath: string, regionIdPath: string } | null}
 */
export function resolveRegionPath(rows, regionText) {
  const names = String(regionText || '').split(/[\s,，/]+/u).filter(Boolean)
  if (!names.length || !rows.length) return null
  let parentId = '0'
  const ids = []
  const matched = []
  for (const name of names) {
    if (ids.length >= 4) break
    const candidates = rows.filter((row) => row.parentId === parentId)
    const hit = candidates.find((row) => row.name === name)
      || candidates.find((row) => row.name.includes(name) || name.includes(row.name))
    if (!hit) break
    ids.push(hit.id)
    matched.push(hit.name)
    parentId = hit.id
  }
  // The mall accepts three or four levels; three levels cover every region, while a
  // fourth level is used when the selector has street rows.
  return ids.length >= 3
    ? { regionPath: matched.join(','), regionIdPath: ids.join(',') }
    : null
}
