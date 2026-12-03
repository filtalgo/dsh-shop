/**
 * Product references inside a discovery answer.
 *
 * The hosted agent answers follow-up questions ("这两款对比一下", "这款的成分？") in prose and
 * often publishes no product documents, so the turn carries no structured card. The plugin
 * keeps a per-conversation catalog of products it has already shown and the answer usually
 * names those products again; matching them back to the catalog lets the reply carry cards
 * for single-product Q&A and comparisons without a second Control request.
 */

const PRODUCT_URL_RE = /https:\/\/m\.filtalgo\.com\/pages\/goods\/product\/detail\?[^\s)\]"'<>]+/gu
const MARKDOWN_LINK_RE = /\[([^\]]{1,120})\]\((https:\/\/m\.filtalgo\.com\/pages\/goods\/product\/detail\?[^)]+)\)/gu
const MAX_INFERRED = 5

/** Normalized text used for title matching: no spaces, punctuation or markdown noise. */
function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\u3000·•,，.。;；:：!！?？()（）[\]【】<>《》"'“”‘’、/\\|_-]+/gu, '')
}

function firstId(value) {
  return typeof value === 'string' && value ? value : null
}

/** Merge new products into a conversation catalog, replacing older snapshots by id. */
export function mergeCatalog(previous, products) {
  const merged = { ...(previous && typeof previous === 'object' ? previous : {}) }
  for (const product of Array.isArray(products) ? products : []) {
    if (!product || typeof product !== 'object') continue
    const id = firstId(product.id)
    if (!id) continue
    merged[id] = { ...product }
  }
  // Keep the newest entries; the projection only ever shows a handful at a time.
  const entries = Object.entries(merged)
  return Object.fromEntries(entries.slice(-40))
}

function productsOf(catalog) {
  return Object.values(catalog && typeof catalog === 'object' ? catalog : {})
    .filter((product) => product && typeof product === 'object' && typeof product.id === 'string' && product.id)
}

function urlIds(href) {
  try {
    const url = new URL(href)
    return {
      goodsId: firstId(url.searchParams.get('goodsId')),
      skuId: firstId(url.searchParams.get('skuId')),
    }
  } catch {
    return { goodsId: null, skuId: null }
  }
}

/**
 * Longest common run between a product title and a normalized text.
 *
 * Prefix matching alone misses titles like `【超级面膜】Water riddle 多效…` when the answer
 * says just `Water riddle 多效…`; a common run keeps that case together without matching
 * generic two-character words.
 */
function longestCommonRunIndex(title, text, minLength) {
  if (!title || !text) return null
  let above = new Array(text.length + 1).fill(0)
  let bestLength = 0
  let bestEnd = -1
  for (let row = 1; row <= title.length; row += 1) {
    const current = new Array(text.length + 1).fill(0)
    const char = title[row - 1]
    for (let column = 1; column <= text.length; column += 1) {
      if (char !== text[column - 1]) continue
      const length = above[column - 1] + 1
      current[column] = length
      if (length > bestLength) {
        bestLength = length
        bestEnd = column
      }
    }
    above = current
  }
  if (bestLength < minLength) return null
  return bestEnd - bestLength
}

/**
 * Position of one product in a normalized text, or null.
 *
 * Goods/SKU ids are checked first because they are exact; then the longest common title run.
 */
function titleMatchIndex(product, normalizedText, minLength = 4) {
  for (const id of [product.goodsId, product.skuId]) {
    if (typeof id !== 'string' || !id) continue
    const index = normalizedText.indexOf(normalize(id))
    if (index >= 0) return index
  }
  const title = normalize(product.title)
  if (!title) return null
  return longestCommonRunIndex(title, normalizedText, minLength)
}

/** Products the user explicitly named in the request (single-product questions, comparisons). */
function namedInQuestion(question, list) {
  const normalized = normalize(question)
  if (!normalized) return []
  return list
    .map((product) => ({ product, index: titleMatchIndex(product, normalized, 3) }))
    .filter((entry) => entry.index !== null)
    .sort((left, right) => left.index - right.index)
}

function markdownTitleFor(href, answer) {
  for (const match of answer.matchAll(MARKDOWN_LINK_RE)) {
    if (match[2] === href) return match[1].trim()
  }
  return ''
}

function stubFromUrl(href, answer) {
  const { goodsId, skuId } = urlIds(href)
  if (!goodsId && !skuId) return null
  const title = markdownTitleFor(href, answer)
  return {
    id: goodsId || skuId,
    documentId: null,
    schema: 'inferred.product-link/v1',
    rank: 0,
    title: title || '商品',
    subtitle: '',
    price: null,
    originalPrice: null,
    currency: 'CNY',
    spec: '',
    thumbnail: '',
    thumbnailFallback: '',
    availability: '',
    goodsId,
    skuId,
    score: null,
    overview: '',
    reason: '',
    brand: '',
    store: '',
    advantage: null,
    url: href,
    verifiedAt: '',
  }
}

/**
 * Cards for the products an answer refers to.
 *
 * 1. Product-detail links are the strongest signal: match the catalog by goods/sku id, or
 *    fall back to a placeholder card built from the link so the reply still has a card.
 * 2. Otherwise match catalog titles against the answer text. Titles are matched by their
 *    longest prefix because the agent often drops the trailing spec from the card title.
 *
 * @param {string} answer hosted-agent Markdown
 * @param {Record<string, unknown>} catalog conversation catalog (products keyed by id)
 * @param {string} [question] the user's request, used to keep a single-product answer to one card
 * @returns {Array<Record<string, unknown>>} at most five products, in answer order
 */
export function inferReferencedProducts(answer, catalog, question = '') {
  const text = typeof answer === 'string' ? answer : ''
  if (!text.trim()) return []
  const list = productsOf(catalog)

  // The user naming specific products wins: a single-product question shows one card even
  // when the answer also mentions alternatives; a comparison shows the compared cards.
  const named = namedInQuestion(question, list)
  if (named.length) {
    return named.slice(0, MAX_INFERRED).map((entry, position) => ({ ...entry.product, rank: position + 1 }))
  }

  const byGoods = new Map()
  const bySku = new Map()
  for (const product of list) {
    if (product.goodsId) byGoods.set(String(product.goodsId), product)
    if (product.skuId) bySku.set(String(product.skuId), product)
  }

  const picked = []
  const seen = new Set()
  const add = (product, index) => {
    if (!product || !product.id || seen.has(product.id)) return
    seen.add(product.id)
    picked.push({ product, index })
  }

  for (const match of text.matchAll(PRODUCT_URL_RE)) {
    const href = match[0]
    const { goodsId, skuId } = urlIds(href)
    const known = (goodsId && byGoods.get(goodsId)) || (skuId && bySku.get(skuId))
    if (known) add(known, match.index ?? picked.length)
    else add(stubFromUrl(href, text), match.index ?? picked.length)
  }

  const linkedIds = new Set(picked.map((entry) => entry.product.id))
  const normalized = normalize(text.replace(PRODUCT_URL_RE, ''))
  for (const product of list) {
    if (linkedIds.has(product.id)) continue
    const index = titleMatchIndex(product, normalized, 6)
    if (index !== null) add(product, index)
  }

  return picked
    .sort((left, right) => left.index - right.index)
    .slice(0, MAX_INFERRED)
    .map((entry, position) => ({ ...entry.product, rank: position + 1 }))
}
