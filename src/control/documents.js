import { ControlError } from './errors.js'

const DEFAULT_LIMIT = 200
const MAX_PAGES = 20

/**
 * Reads the session's public documents.
 *
 * Incremental reads start at the revision captured before submission, so a turn only sees
 * what that turn produced. Pages are followed while `next_cursor` advances strictly; the
 * newest revision of each `document_id` wins and deleted documents never surface.
 */
export async function fetchDocuments({
  transport,
  token,
  sessionId,
  afterRevision = 0,
  limit = DEFAULT_LIMIT,
  maxPages = MAX_PAGES,
}) {
  if (!sessionId) throw new ControlError('BAD_INPUT', '缺少会话标识')
  const base = `/api/v2/sessions/${encodeURIComponent(sessionId)}/documents`

  const byId = new Map()
  let cursor = 0
  let revision = afterRevision

  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({ after_order: String(cursor), limit: String(limit) })
    if (afterRevision > 0) params.set('after_revision', String(afterRevision))
    const payload = await transport.get(`${base}?${params.toString()}`, { token })

    if (!payload || typeof payload !== 'object') {
      throw new ControlError('INVALID_RESPONSE', '筛电服务返回的文档结构无效')
    }
    if (typeof payload.revision === 'number' && payload.revision > revision) {
      revision = payload.revision
    }

    const documents = Array.isArray(payload.documents) ? payload.documents : []
    for (const document of documents) {
      if (!document || typeof document !== 'object') continue
      const id = document.document_id
      if (typeof id !== 'string' || !id) continue
      const previous = byId.get(id)
      if (!previous || (document.revision || 0) > (previous.revision || 0)) byId.set(id, document)
    }

    const next = payload.next_cursor
    if (next === null || next === undefined) {
      return { documents: [...byId.values()].filter((document) => !document.deleted), revision }
    }
    if (typeof next !== 'number' || !Number.isInteger(next) || next <= cursor) {
      throw new ControlError('INVALID_CURSOR', '筛电服务返回的文档游标无效', { retryable: false })
    }
    cursor = next
  }

  throw new ControlError('DOCUMENT_LIMIT', '本轮文档过多，请重试或稍后再查询', { retryable: true })
}

/** Latest non-deleted document for one kind, or null. */
export function latestDocument(documents, kind) {
  let best = null
  for (const document of documents || []) {
    if (!document || document.deleted) continue
    if (document.kind !== kind) continue
    if (!best || (document.revision || 0) > (best.revision || 0)) best = document
  }
  return best
}

export const SHOPPING_BLOCK_PREFIX = 'filtalgo.shopping.block:'
export const PRODUCT_ANALYSIS_BLOCK_PREFIX = 'filtalgo.product-analysis.block:'
export const ORDERS_DOCUMENT_KIND = 'filtalgo.commerce.orders'

export function isSupportedBlockKind(kind) {
  if (typeof kind !== 'string') return false
  const trimmed = kind.trim()
  return trimmed.startsWith(SHOPPING_BLOCK_PREFIX) || trimmed.startsWith(PRODUCT_ANALYSIS_BLOCK_PREFIX)
}

export function blockInfoOf(document) {
  if (!document || document.deleted || typeof document !== 'object') return null
  const kind = typeof document.kind === 'string' ? document.kind.trim() : ''
  if (!isSupportedBlockKind(kind)) return null
  const value = document.value && typeof document.value === 'object' ? document.value : {}
  const block = value.block && typeof value.block === 'object' ? value.block : {}
  const prefix = kind.startsWith(SHOPPING_BLOCK_PREFIX) ? SHOPPING_BLOCK_PREFIX : PRODUCT_ANALYSIS_BLOCK_PREFIX
  const schema = typeof block.schema === 'string' && block.schema.trim() ? block.schema.trim() : kind.slice(prefix.length)
  const payload = block.payload && typeof block.payload === 'object' ? block.payload : {}
  const fallbackText = typeof block.fallbackText === 'string' ? block.fallbackText : ''
  return { kind, schema, payload, fallbackText }
}

/** Latest non-deleted block document matching any schema in `schemas`, or null. */
export function latestBlockBySchemas(documents, schemas) {
  const allowed = schemas instanceof Set ? schemas : new Set(schemas || [])
  let best = null
  for (const document of documents || []) {
    const info = blockInfoOf(document)
    if (!info || !allowed.has(info.schema)) continue
    if (!best || (document.revision || 0) >= (best.revision || 0)) best = document
  }
  return best
}

const PUBLIC_TEXT_KIND = 'filtalgo.shopping.text'
const ANSWER_MAX_CHARS = 2_000

function byDisplayOrder(left, right) {
  const order = (left.display_order ?? 0) - (right.display_order ?? 0)
  if (order !== 0) return order
  return (left.revision ?? 0) - (right.revision ?? 0)
}

/**
 * The authoritative answer of one request.
 *
 * Preferred path: `request.status.value.answer_document_id` → that message document.
 * Deployed Shopping builds leave that reference empty and publish the reply as
 * `filtalgo.shopping.text` chunks instead; those are aggregated in display order and
 * labelled `current-turn-public-text`, matching the official client's compatibility rule.
 * The result is capped because the chunks can carry Markdown with image URLs.
 */
export function extractAnswer(documents, requestId) {
  const list = documents || []
  const statusDoc = list.find(
    (document) => document && !document.deleted && document.kind === 'request.status' && document.request_id === requestId,
  )
  const reference = statusDoc && statusDoc.value && statusDoc.value.answer_document_id
  if (typeof reference === 'string' && reference) {
    const answer = list.find((document) => document && document.document_id === reference)
    const value = answer && answer.value
    if (value && typeof value === 'object' && value.role === 'assistant' && typeof value.content === 'string') {
      return { text: value.content.slice(0, ANSWER_MAX_CHARS), source: 'answer-document' }
    }
  }

  const chunks = list
    .filter(
      (document) =>
        document &&
        !document.deleted &&
        document.kind === PUBLIC_TEXT_KIND &&
        document.schema_version === 1 &&
        (document.request_id === null ||
          document.request_id === undefined ||
          document.request_id === '' ||
          document.request_id === requestId) &&
        document.value &&
        typeof document.value.content === 'string',
    )
    .sort(byDisplayOrder)

  if (!chunks.length) return { text: '', source: 'none' }
  const text = chunks
    .map((document) => document.value.content.trim())
    .filter(Boolean)
    .join('\n\n')
  return { text: text.slice(0, ANSWER_MAX_CHARS), source: 'current-turn-public-text' }
}
