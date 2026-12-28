/**
 * `/shop` argument grammar.
 *
 * One command, `--key value` flags, no positional arguments beyond the operation. The
 * command layer owns this grammar because the DSH command contract passes `rawInput`
 * verbatim and offers no completion schema.
 */
export function parseShopInput(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (!text) return { op: '', args: {}, positionals: [] }
  const tokens = text.split(/\s+/)
  const op = (tokens.shift() || '').toLowerCase()
  const args = {}
  const explicitKeys = new Set()
  const positionals = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token.startsWith('--') || token === '--') {
      positionals.push(token)
      continue
    }
    const key = token.slice(2)
    if (!key) continue
    explicitKeys.add(key)
    const next = tokens[index + 1]
    if (next === undefined || next.startsWith('--')) {
      args[key] = true
      continue
    }
    args[key] = next
    index += 1
  }
  for (const key of [...explicitKeys]) {
    if (!key.includes('-')) continue
    const camel = key.replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase())
    if (camel !== key && !explicitKeys.has(camel)) {
      args[camel] = args[key]
    }
  }
  return { op, args, positionals }
}

/** Boolean flag: `--confirm` alone means true; `--confirm false` means false. */
export function flagValue(value) {
  if (value === undefined) return false
  if (value === true) return true
  return !['false', '0', 'no', 'off'].includes(String(value).trim().toLowerCase())
}

/** Positive integer within a closed range, or null when invalid. */
export function intInRange(value, min, max) {
  if (value === undefined || value === true) return null
  const number = Number.parseInt(String(value).trim(), 10)
  if (!Number.isFinite(number)) return null
  if (number < min || number > max) return null
  return number
}

/** One trimmed non-empty string, or null. */
export function identifier(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text && !text.startsWith('--') ? text : null
}

/** Parse one `--selected true|false` flag; null when absent or invalid. */
export function booleanFlag(value) {
  if (typeof value === 'boolean') return value
  if (value === undefined) return null
  const text = String(value).trim().toLowerCase()
  if (text === 'true' || text === '1' || text === 'yes') return true
  if (text === 'false' || text === '0' || text === 'no') return false
  return null
}
