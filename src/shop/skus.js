import { identifier } from './args.js'
import { failureResult, recordSample } from './common.js'
import { customerServiceUrlFrom } from './customer-link.js'
import { encodeMachineBlock } from './machine.js'
import {
  normalizeBrandProfile,
  normalizeDetailReviews,
  normalizePriceSamples,
  normalizeRegulatoryEvidence,
  normalizeTrust,
} from '../control/normalize.js'

/** Read-only product/SKU lookups. These gateway tools are public; no member token is needed. */
const OPS = ['sku-list', 'sku-detail']

const CACHE_TTL_MS = 5 * 60 * 1000

export function isSkuOp(op) {
  return OPS.includes(op)
}

export function skuOpNames() {
  return OPS.slice()
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function text(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function numberValue(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function money(value) {
  const amount = numberValue(value)
  return amount === null ? null : `¥${amount.toFixed(2)}`
}

function safeImage(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return ''
  if (/[\u0000-\u0020\u007f]/u.test(value)) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? value : ''
  } catch {
    return ''
  }
}

/**
 * Normalize the mall's `price_advantage` into the same shape the A2A card uses.
 *
 * The public search/detail tools publish `{ status, current_landed_price, samples:[...] }`;
 * the plugin's comparison UI expects platform/current/comparison/saving/comparedAt/sourceUrl.
 */
export function normalizeAdvantage(value) {
  const raw = object(value)
  if (!raw) return null
  if (raw.status && raw.status !== 'available') return null
  const samples = Array.isArray(raw.samples) ? raw.samples.map(object).filter(Boolean) : []
  const sample = samples[0] || raw
  const platform = text(sample.platform_name, sample.platform, raw.platform_name)
  const current = money(raw.current_landed_price ?? raw.current_price ?? sample.current_landed_price)
  const comparison = money(sample.comparison_price ?? raw.comparison_price)
  const saving = money(sample.advantage_amount ?? sample.saving_amount ?? raw.advantage_amount ?? raw.saving_amount)
  const comparedAt = text(sample.collected_at, sample.compared_at, raw.collected_at, raw.compared_at)
  const sourceUrl = safeImage(sample.source_url ?? raw.source_url)
  if (!platform && !comparison && !saving) return null
  return {
    platform,
    current,
    comparison,
    saving,
    comparedAt,
    ...(sourceUrl ? { sourceUrl } : {}),
  }
}

/** `spu_attributes`/`attributes` object → the `{name, values}` rows the detail page renders. */
function paramsFromAttributes(value) {
  const attributes = object(value)
  if (!attributes) return []
  const rows = []
  for (const [name, raw] of Object.entries(attributes)) {
    const values = Array.isArray(raw) ? raw.map((item) => text(item)).filter(Boolean) : [text(raw)]
    const filled = values.filter(Boolean)
    if (filled.length) rows.push({ name, values: filled })
    if (rows.length >= 40) break
  }
  return rows
}

function payload(args) {
  let raw = args
  if (typeof args.payload === 'string' && args.payload) {
    try {
      const decoded = JSON.parse(decodeURIComponent(args.payload))
      if (decoded && typeof decoded === 'object') raw = { ...args, ...decoded }
    } catch {
      /* Validation below reports the missing field. */
    }
  }
  return raw
}

function lookupInput(value) {
  const raw = payload(value)
  return {
    title: identifier(raw.title) || identifier(raw.query),
    goodsId: identifier(raw.goodsId) || identifier(raw.goods_id) || identifier(raw.productId),
    skuId: identifier(raw.skuId) || identifier(raw.sku_id),
    productId: identifier(raw.productId),
  }
}

function rowsFrom(value) {
  const root = object(value)
  if (!root) return []
  const data = object(root.data)
  const candidates = [
    root.items,
    root.products,
    root.skus,
    data && data.items,
    data && data.products,
    data && data.skus,
  ]
  for (const rows of candidates) if (Array.isArray(rows)) return rows.map(object).filter(Boolean)
  return []
}

/** Sort spec keys so a SKU always renders the same way. */
export function specText(specs) {
  if (typeof specs === 'string') {
    try {
      return specText(JSON.parse(specs))
    } catch {
      return specs.trim()
    }
  }
  const value = object(specs)
  if (!value) return ''
  return Object.keys(value)
    .sort()
    .map((key) => text(value[key]))
    .filter(Boolean)
    .join(' · ')
}

function normalizeSku(value, item, defaultSkuId, currentSkuId) {
  const sku = object(value)
  if (!sku) return null
  const skuId = text(sku.sku_id, sku.skuId, sku.id)
  if (!skuId) return null
  const inventory = Object.hasOwn(sku, 'inventory')
    ? numberValue(sku.inventory)
    : numberValue(sku.stock, item.inventory)
  const specs = object(sku.specs) || {}
  return {
    skuId,
    spuId: text(sku.spu_id, sku.spuId, item.spu_id, item.spuId, item.product_id),
    title: text(sku.title, item.title),
    price: money(sku.price ?? item.price),
    inventory: inventory === null ? null : Math.max(0, Math.trunc(inventory)),
    image: safeImage(sku.image) || safeImage(item.image),
    specs,
    spec: specText(specs) || text(item.title),
    isDefault: skuId === defaultSkuId,
    isCurrent: skuId === currentSkuId,
  }
}

function normalizeItem(item) {
  const value = object(item)
  if (!value || typeof value.title !== 'string' || !value.title.trim()) return null
  const skus = Array.isArray(value.skus)
    ? value.skus.map((sku) => normalizeSku(sku, value, text(value.default_sku_id, value.defaultSkuId), ''))
      .filter(Boolean)
    : []
  return {
    spuId: text(value.spu_id, value.spuId, value.product_id, value.productId, value.goods_id, value.goodsId),
    title: value.title.trim(),
    defaultSkuId: text(value.default_sku_id, value.defaultSkuId),
    price: money(value.price),
    inventory: numberValue(value.inventory),
    image: safeImage(value.image),
    brand: text(value.brand, value.brand_name),
    advantage: normalizeAdvantage(value.price_advantage ?? value.priceAdvantage),
    attributes: object(value.spu_attributes) || object(value.attributes) || {},
    skus,
  }
}

/** Pick the search hit that belongs to the A2A card, preferring exact identifiers. */
export function matchSearchItem(items, input) {
  const rows = Array.isArray(items) ? items : []
  const normalized = rows.map(normalizeItem).filter(Boolean)
  const goodsId = text(input.goodsId, input.productId)
  const skuId = input.skuId
  const title = text(input.title).toLowerCase()
  if (goodsId) {
    const exactGoods = normalized.find((item) => item.spuId === goodsId)
    if (exactGoods) return exactGoods
  }
  if (skuId) {
    const exactSku = normalized.find((item) => item.skus.some((sku) => sku.skuId === skuId))
    if (exactSku) return exactSku
  }
  if (title) {
    const exactTitle = normalized.find((item) => item.title.toLowerCase() === title)
    if (exactTitle) return exactTitle
    const contains = normalized.find((item) => item.title.toLowerCase().includes(title) || title.includes(item.title.toLowerCase()))
    if (contains) return contains
  }
  return null
}

function skuBook(item, input) {
  const requested = input.skuId || ''
  const selectedSkuId = requested && item.skus.some((sku) => sku.skuId === requested)
    ? requested
    : (item.defaultSkuId && item.skus.some((sku) => sku.skuId === item.defaultSkuId)
      ? item.defaultSkuId
      : (item.skus[0] ? item.skus[0].skuId : ''))
  const skus = item.skus.map((sku) => ({
    ...sku,
    isCurrent: sku.skuId === selectedSkuId,
    isDefault: sku.skuId === item.defaultSkuId,
  }))
  return {
    productId: text(input.goodsId, input.productId, item.spuId),
    goodsId: item.spuId,
    title: item.title,
    sourcePrice: item.price,
    sourceInventory: item.inventory,
    image: item.image,
    brand: item.brand || '',
    advantage: item.advantage || null,
    attributes: item.attributes || {},
    defaultSkuId: item.defaultSkuId || (skus[0] ? skus[0].skuId : ''),
    selectedSkuId,
    skus,
    customerServiceUrl: customerServiceUrlFrom(item),
  }
}

function findDetailRow(value, skuId) {
  const rows = rowsFrom(value)
  return rows.find((row) => text(row.sku_id, row.skuId, row.id) === skuId) || rows[0] || null
}

function normalizeDetail(value, skuId) {
  const root = object(value)
  const row = findDetailRow(value, skuId)
  const source = row || root || {}
  const data = object(source.data) || source
  const priceAdvantage = object(data.price_advantage ?? data.priceAdvantage ?? source.price_advantage ?? source.priceAdvantage)
  const attributes = object(data.spu_attributes)
    || object(data.attributes)
    || object(source.spu_attributes)
    || object(source.attributes)
    || null
  const rawParams = Array.isArray(data.params)
    ? data.params
    : (Array.isArray(source.params) ? source.params : paramsFromAttributes(attributes))
  const rawSkus = Array.isArray(data.skus)
    ? data.skus
    : (Array.isArray(source.skus) ? source.skus : [])
  const defaultSkuId = text(data.default_sku_id, data.defaultSkuId, source.default_sku_id, source.defaultSkuId)
  const skus = rawSkus
    .map((sku) => normalizeSku(sku, data, defaultSkuId, skuId))
    .filter(Boolean)
  const goodsId = text(
    data.spu_id,
    data.spuId,
    data.goods_id,
    data.goodsId,
    source.spu_id,
    source.spuId,
    source.goods_id,
    source.goodsId,
    skus[0] && skus[0].spuId,
  )
  const rawSamples = Array.isArray(data.price_samples)
    ? data.price_samples
    : (priceAdvantage && Array.isArray(priceAdvantage.samples) ? priceAdvantage.samples : [])
  const priceSamples = normalizePriceSamples(rawSamples)
  const trust = normalizeTrust(data.trust || source.trust)
  const brandProfile = normalizeBrandProfile(data.brand_profile || data.brandProfile || (object(data.brand) ? data.brand : null))
  const regulatoryEvidence = normalizeRegulatoryEvidence(data.regulatory_evidence || source.regulatory_evidence)
  const reviews = normalizeDetailReviews(data.reviews || source.reviews)
  return {
    skuId: text(data.sku_id, data.skuId, data.id, skuId),
    goodsId,
    title: text(data.title, data.name, source.title, source.name),
    price: money(data.price ?? source.price),
    originalPrice: money(data.original_price ?? data.originalPrice ?? data.market_price ?? source.original_price),
    stock: numberValue(data.stock, data.inventory, source.stock, source.inventory),
    specs: object(data.specs) || object(source.specs) || {},
    params: rawParams,
    priceAdvantage: priceAdvantage || null,
    advantage: normalizeAdvantage(priceAdvantage),
    priceSamples,
    trust,
    brandProfile,
    regulatoryEvidence,
    reviews,
    productDocument: text(data.product_document, data.productDocument, source.product_document, source.productDocument),
    image: safeImage(data.image ?? data.image_url ?? source.image ?? source.image_url),
    brand: text(data.brand, data.brand_name, source.brand, source.brand_name),
    attributes: attributes || {},
    defaultSkuId,
    skus,
  }
}

/**
 * Product/SKU read operations.
 *
 * `sku-list` calls the public search tool once per product and caches the answer; opening the
 * spec picker repeatedly must not create a search session every click. `sku-detail` is called
 * only for the SKU the user selected.
 */
export function createSkuOps({ gateway, metrics, now = () => Date.now(), timeoutMs = 12_000 }) {
  const cache = new Map()

  function record(op, startedAt, result) {
    recordSample({ metrics, now, op, startedAt, result })
  }

  async function search(input, token = null) {
    const key = text(input.goodsId, input.productId, input.skuId) || text(input.title)
    const cached = cache.get(key)
    if (cached && cached.expiresAt > now()) return cached.value
    const options = token ? { accessToken: token, timeoutMs } : { anonymous: true, timeoutMs }
    const result = await gateway.callTool('start_product_search', {
      query: input.title || input.goodsId || input.skuId,
      limit: 20,
    }, options)
    const item = matchSearchItem(rowsFrom(result), input)
    const value = item ? { ok: true, value: skuBook(item, input) } : { ok: false, value: null }
    cache.set(key, { expiresAt: now() + CACHE_TTL_MS, value })
    return value
  }

  async function detail(skuId, { goodsId: requestedGoodsId = '' } = {}) {
    const result = await gateway.callTool('get_product_details', {
      productIds: [skuId],
    }, { anonymous: true, timeoutMs })
    const value = normalizeDetail(result, skuId)
    const customerServiceUrl = customerServiceUrlFrom(result)
    if (customerServiceUrl) value.customerServiceUrl = customerServiceUrl
    const targetGoodsId = requestedGoodsId || value.goodsId || ''
    // Best-effort P3 trust, regulatory evidence & local verified review enrichment;
    // silently ignored when the gateway does not expose these tools so product details never fail.
    if (targetGoodsId || value.title) {
      const enrichTimeout = Math.min(timeoutMs, 3_500)
      const reviewTimeout = Math.min(timeoutMs, 2_500)
      const [trustRaw, evidenceRaw, feedbackRaw] = await Promise.all([
        !targetGoodsId || value.trust
          ? Promise.resolve(null)
          : gateway.callTool('get_product_trust', { goodsId: targetGoodsId }, { anonymous: true, timeoutMs: enrichTimeout }).catch(() => null),
        !targetGoodsId || (value.regulatoryEvidence && value.regulatoryEvidence.length)
          ? Promise.resolve(null)
          : gateway.callTool('get_product_evidence', { goodsId: targetGoodsId }, { anonymous: true, timeoutMs: enrichTimeout }).catch(() => null),
        value.reviews || !value.title
          ? Promise.resolve(null)
          : gateway.callTool('product_feedback_get', {
              goodsName: value.title,
              type: 'tester_review',
              pageNumber: 1,
              pageSize: 5,
            }, { anonymous: true, timeoutMs: reviewTimeout }).catch(() => null),
      ])
      if (trustRaw && !value.trust) {
        const trustObj = object(trustRaw.trust) || object(trustRaw.data) || object(trustRaw)
        const normalizedTrust = normalizeTrust(trustObj)
        if (normalizedTrust) value.trust = normalizedTrust
      }
      if (evidenceRaw && (!value.regulatoryEvidence || !value.regulatoryEvidence.length)) {
        const rawList = Array.isArray(evidenceRaw.regulatory_evidence)
          ? evidenceRaw.regulatory_evidence
          : (Array.isArray(evidenceRaw.evidences)
              ? evidenceRaw.evidences
              : (Array.isArray(evidenceRaw.items) ? evidenceRaw.items : []))
        const normalizedEv = normalizeRegulatoryEvidence(rawList)
        if (normalizedEv.length) value.regulatoryEvidence = normalizedEv
      }
      if (feedbackRaw && !value.reviews) {
        const page = object(feedbackRaw.result) || object(feedbackRaw.data) || object(feedbackRaw)
        const records = page && Array.isArray(page.records) ? page.records : []
        const buyerRows = []
        const testerRows = []
        for (const row of records) {
          const item = object(row)
          if (!item) continue
          const content = text(item.content)
          if (!content || /^(?:系统默认好评|默认好评|此用户没有填写评价|该用户没有填写评价|用户未填写评价)[。！!.、\s]*$/u.test(content)) {
            continue
          }
          const rawType = text(item.sourceType, item.source_type).toUpperCase()
          if (rawType === 'PLATFORM_BUYER_REVIEW' || rawType === 'BUYER_REVIEW') {
            buyerRows.push({ ...item, source_type: 'BUYER_REVIEW' })
          } else if (rawType === 'TESTER_FEEDBACK' || rawType === 'TESTER_REVIEW') {
            testerRows.push({ ...item, source_type: 'TESTER_FEEDBACK' })
          }
        }
        const ordered = [...buyerRows, ...testerRows].slice(0, 3)
        if (ordered.length) {
          const normalizedReviews = normalizeDetailReviews({
            buyer_count: buyerRows.length,
            items: ordered,
          })
          if (normalizedReviews) value.reviews = normalizedReviews
        }
      }
    }
    return value
  }

  async function execute({ op, args = {} }) {
    const startedAt = now()
    const at = startedAt
    try {
      if (!isSkuOp(op)) {
        const result = { kind: 'error', text: `未知操作「${op}」` }
        record(op, startedAt, result)
        return result
      }
      if (op === 'sku-list') {
        const input = lookupInput(args)
        if (!input.title && !input.goodsId && !input.skuId) {
          const result = { kind: 'error', text: '缺少商品标题或商品编号' }
          record(op, startedAt, result)
          return result
        }
        const found = await search(input)
        if (!found.ok || !found.value) {
          const result = {
            kind: 'success',
            text: encodeMachineBlock('没有从商城搜索到该商品的完整规格', {
              kind: 'skus',
              productId: input.goodsId || input.productId || '',
              goodsId: input.goodsId || '',
              title: input.title || '',
              selectedSkuId: input.skuId || '',
              defaultSkuId: '',
              skus: [],
              warning: true,
              at,
            }),
          }
          record(op, startedAt, result)
          return result
        }
        const block = encodeMachineBlock(
          `已加载 ${found.value.skus.length} 个规格`,
          { kind: 'skus', ...found.value, warning: found.value.skus.length === 0, at },
        )
        const result = { kind: 'success', text: block }
        record(op, startedAt, result)
        return result
      }

      const skuId = identifier(args.skuId) || identifier(args.sku_id) || identifier(args.sku)
      const goodsId = identifier(args.goodsId) || identifier(args.goods_id) || identifier(args.goods)
      if (!skuId) {
        const result = { kind: 'error', text: '缺少 SKU 编号' }
        record(op, startedAt, result)
        return result
      }
      const value = await detail(skuId, { goodsId })
      const result = {
        kind: 'success',
        text: encodeMachineBlock('已加载规格详情', {
          kind: 'sku-detail',
          skuId,
          detail: value,
          warning: !value.title && !value.params.length && !value.productDocument,
          at,
        }),
      }
      record(op, startedAt, result)
      return result
    } catch (error) {
      const failed = failureResult(error)
      record(op, startedAt, failed)
      return failed
    }
  }

  return { execute, ops: OPS }
}
