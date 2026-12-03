/**
 * The machine-readable block carried inside a `/shop` command result.
 *
 * A command result reaches the client as text only, and `command/done` is the one session
 * event the projection can fold. The block therefore travels in that text: the first line
 * is human copy, everything after the marker is one JSON object. Readers must treat a
 * missing marker or an unknown version as "no data" instead of failing the command.
 */
export const SHOP_DATA_MARKER = '[[SHOP_DATA]]'

/** Current block schema version; bump only for an incompatible shape. */
export const SHOP_DATA_VERSION = 1

/** Matches a mainland mobile number not already embedded in a longer digit run. */
const MOBILE_RE = /(?<!\d)(1[3-9]\d{9})(?!\d)/gu

/**
 * Mask every mainland mobile number in one model-facing string.
 *
 * The full block keeps reaching the client through the tool result's `meta`; what the model
 * reads (and can quote back into the conversation) only ever contains the masked form, which
 * satisfies the "hide the middle four digits" rule for chat text as well as cards.
 */
export function maskMobiles(text) {
  if (typeof text !== 'string' || !text) return text
  return text.replace(MOBILE_RE, (mobile) => `${mobile.slice(0, 3)}****${mobile.slice(7)}`)
}

/** Join one human summary and one payload into the stored command text. */
export function encodeMachineBlock(summary, payload) {
  const text = typeof summary === 'string' && summary ? summary : '完成'
  const value = { v: SHOP_DATA_VERSION, ...payload }
  return `${text}\n${SHOP_DATA_MARKER}\n${JSON.stringify(value)}`
}

/**
 * Read the machine block out of command text.
 *
 * @param {unknown} text command result text
 * @returns {Record<string, unknown> | null} payload, or null when absent/malformed
 */
export function decodeMachineBlock(text) {
  if (typeof text !== 'string') return null
  const index = text.indexOf(SHOP_DATA_MARKER)
  if (index === -1) return null
  const tail = text.slice(index + SHOP_DATA_MARKER.length).trim()
  if (!tail) return null
  try {
    const parsed = JSON.parse(tail)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (parsed.v !== SHOP_DATA_VERSION) return null
    return parsed
  } catch {
    return null
  }
}

/** Human part of a command result: everything before the marker, first line only. */
export function machineSummary(text) {
  if (typeof text !== 'string') return ''
  const index = text.indexOf(SHOP_DATA_MARKER)
  const head = index === -1 ? text : text.slice(0, index)
  const line = head.split(/\r?\n/).map((value) => value.trim()).find(Boolean)
  return line || ''
}
