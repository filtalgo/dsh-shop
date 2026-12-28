/**
 * Turns raw Control documents into the stable structures the plugin renders.
 *
 * Field names and money conventions mirror the shipped shopping client
 * (`项目源码/Filtmall-Shopping-Skill/scripts/cards.py` and `commerce_render.py`) so the
 * plugin shows the same facts the official Skill shows, not a private reinterpretation:
 * product prices are major units, cart prices are major units, checkout prices and amounts
 * are `{ currency, minor_units }` divided by 100.
 */

import {
  ORDERS_DOCUMENT_KIND,
  PRODUCT_ANALYSIS_BLOCK_PREFIX,
  SHOPPING_BLOCK_PREFIX,
  blockInfoOf,
  latestBlockBySchemas,
  latestDocument,
} from './documents.js'
import { getActiveMallOrigin, rewriteToActiveMallOrigin } from '../env-origin.js'

const PRODUCT_KIND_PREFIX = SHOPPING_BLOCK_PREFIX
const PRODUCT_LIST_SCHEMAS = new Set(['filtmall.products/v1', 'filtmall.products/v2'])
const PRODUCT_CARD_SCHEMAS = new Set(['filtmall.product-card/v1', 'filtmall.product-card/v2'])
const PRODUCT_DETAIL_SCHEMAS = new Set(['filtmall.product-detail/v1'])
const PRODUCT_COMPARE_SCHEMAS = new Set(['filtmall.product-compare/v1'])
const PRODUCT_ANALYSIS_SCHEMAS = new Set(['filtmall.product-analysis/v1', 'filtmall.product-research/v1'])
const PRODUCT_DETAIL_PATH = '/pages/goods/product/detail'
const CURRENCY_SYMBOLS = { CNY: '¥', USD: '$', EUR: '€', GBP: '£' }
const LINK_RELS = new Set(['payment', 'checkout', 'after_sale', 'cart'])
const BUYER_HOSTS = {
  'buyer.filtalgo.com': 'm.filtalgo.com',
  'pre-buyer.filtalgo.com': 'pre-m.filtalgo.com',
  'dev-buyer.filtalgo.com': 'dev-m.filtalgo.com',
}
const BUYER_PATHS = {
  '/cart': '/pages/tabbar/cart',
  '/user/home/orderCenter/myOrder': '/pages/mine/order/list',
  '/user/home/orderCenter/orderDetail': '/pages/mine/order/detail',
}

export const ORDER_STATUS_LABELS = {
  UNPAID: '待付款',
  UNDELIVERED: '待发货',
  DELIVERED: '待收货 · 运输中',
  COMPLETED: '已完成',
  CANCELLED: '已取消',
  AFTER_SALE: '售后处理中',
}

export const AVAILABILITY_LABELS = {
  in_stock: '有货',
  low_stock: '库存紧张',
  out_of_stock: '缺货',
  preorder: '预售',
  unavailable: '不可售',
}

export function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
}

function cleanNumberText(value) {
  const text = cleanText(value === undefined || value === null ? '' : String(value))
  return /^\d{1,30}(?:\.\d{1,2})?$/.test(text) ? text : ''
}

/** Identifier fields arrive as strings or numbers; both address the same product. */
function textId(value) {
  if (typeof value === 'string') return cleanText(value) || null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/**
 * The hosted agent's prose carries filing identifiers ("备案号粤G妆网备字…") that belong in
 * compliance data, not in a product card. Drop the identifier and tidy the punctuation it
 * leaves behind; filing *efficacy* wording stays because it is useful to a shopper.
 */
export function stripFilingNumbers(text) {
  if (typeof text !== 'string' || !text) return ''
  return text
    .replace(/[，,]?\s*备案号[:：]?\s*[^\s，。；;、）)]*/g, '')
    .replace(/[，,]{2,}/g, '，')
    .replace(/^[，,。；;、\s]+/, '')
    .replace(/[，,]\s*$/, '')
    .trim()
}

/**
 * Some blocks carry a legal disclaimer instead of a description. Showing it as the product's
 * "说明" reads like a rendering bug, so the boilerplate is removed; if nothing is left the
 * card says there is no description rather than repeating the disclaimer.
 */
const DISCLAIMER_PATTERN = /(具体)?商品信息(请)?以(商品)?页面为准[。.]?|仅供参考[。.]?/g

export function stripDisclaimers(text) {
  if (typeof text !== 'string' || !text) return ''
  return text
    .replace(DISCLAIMER_PATTERN, '')
    .replace(/^[，,。；;、\s]+|[，,。；;、\s]+$/g, '')
    .trim()
}

/** `49` → `¥49.00`; accepts numbers or numeric strings, refuses anything else. */
export function formatMajor(value, currency = 'CNY') {
  const symbol = CURRENCY_SYMBOLS[currency]
  if (!symbol) return null
  const text = cleanNumberText(value)
  if (!text) return null
  const [whole, fraction = ''] = text.split('.')
  return `${symbol}${whole}.${fraction.padEnd(2, '0').slice(0, 2)}`
}

/** `{ currency: 'CNY', minor_units: '1880' }` → `¥18.80`; never guesses a missing amount. */
export function formatMinor(amount) {
  if (!amount || typeof amount !== 'object') return null
  const symbol = CURRENCY_SYMBOLS[cleanText(amount.currency)]
  if (!symbol) return null
  const raw = amount.minor_units
  if (typeof raw === 'boolean') return null
  const text = typeof raw === 'string' ? raw : typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : ''
  if (!/^\d{1,30}$/.test(text)) return null
  const minor = BigInt(text)
  const whole = minor / 100n
  const cents = minor % 100n
  return `${symbol}${whole.toString()}.${cents.toString().padStart(2, '0')}`
}

/** `4.60` → `4.6`; scores and other non-money numbers keep their digits and gain no symbol. */
export function formatNumber(value) {
  const text = cleanNumberText(value)
  if (!text) return null
  return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

/** Only https links without embedded credentials or whitespace may become buttons. */
export function sanitizeLink(href) {
  if (typeof href !== 'string') return null
  if (!href || href.length > 2048 || /[\u0000-\u0020\u007f]/.test(href)) return null
  let url
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null
  return url.toString()
}

/** Rewrites the storefront's PC cashier and cart routes to their H5 equivalents. */
export function toMobileUrl(href) {
  const safe = sanitizeLink(href)
  if (!safe) return null
  let url
  try {
    url = new URL(safe)
  } catch {
    return null
  }
  const mapped = BUYER_HOSTS[url.hostname]
  if (!mapped) return rewriteToActiveMallOrigin(safe)
  if (url.pathname === '/payment/cashier') {
    const scenes = url.searchParams.getAll('paymentScene')
    const numbers = url.searchParams.getAll('orderSn')
    const fields = { TRADE: 'trade_sn', ORDER: 'order_sn', RECHARGE: 'recharge_sn' }
    if (scenes.length !== 1 || !fields[scenes[0]] || numbers.length !== 1 || !numbers[0].trim()) return rewriteToActiveMallOrigin(safe)
    for (const blocked of ['trade_sn', 'order_sn', 'recharge_sn', 'sn', 'orderType']) {
      if (url.searchParams.has(blocked)) return rewriteToActiveMallOrigin(safe)
    }
    const next = new URL(`https://${mapped}/pages/mine/payment/payOrder`)
    for (const [key, value] of url.searchParams) {
      if (key === 'paymentScene' || key === 'orderSn') continue
      next.searchParams.append(key, value)
    }
    next.searchParams.append(fields[scenes[0]], numbers[0])
    next.hash = url.hash
    return rewriteToActiveMallOrigin(next.toString())
  }
  if (BUYER_PATHS[url.pathname]) {
    const next = new URL(`https://${mapped}${BUYER_PATHS[url.pathname]}`)
    next.search = url.search
    next.hash = url.hash
    return rewriteToActiveMallOrigin(next.toString())
  }
  return rewriteToActiveMallOrigin(safe)
}

const LINK_LABELS = {
  payment: '打开收银台',
  checkout: '查看结算',
  after_sale: '打开售后详情',
  cart: '打开购物车',
}

export function normalizeLinks(links) {
  const result = []
  for (const link of Array.isArray(links) ? links : []) {
    if (!link || typeof link !== 'object' || !LINK_RELS.has(link.rel)) continue
    const href = toMobileUrl(link.href)
    if (!href) continue
    result.push({ rel: link.rel, label: LINK_LABELS[link.rel], href })
  }
  return result
}

function productUrl(goodsId, skuId) {
  if (!goodsId) return null
  const url = new URL(PRODUCT_DETAIL_PATH, getActiveMallOrigin())
  url.searchParams.set('goodsId', goodsId)
  if (skuId) url.searchParams.set('skuId', skuId)
  return url.toString()
}

/** Strips internal reference tokens like `{r1}`, `({k1})`, `（{e1}）` from user-visible text. */
export function stripRefTokens(value) {
  const cleaned = cleanText(value)
  if (!cleaned) return ''
  return cleaned
    .replace(/[（(]\s*\{[a-zA-Z]\d{1,3}\}\s*[）)]/g, '')
    .replace(/\{[a-zA-Z]\d{1,3}\}/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function normalizeMatchPercent(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  const rounded = Math.round(num)
  return rounded >= 0 && rounded <= 100 ? rounded : null
}

export function normalizeHitTags(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    const text = cleanText(item)
    if (text && !out.includes(text)) out.push(text)
    if (out.length >= 6) break
  }
  return out
}

function stripKeyParamPrefix(text) {
  return cleanText(text).replace(/^核心参数\s*[:：]\s*/u, '').trim()
}

export function normalizeDimensions(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (item && typeof item === 'object') {
      const name = cleanText(item.name || item.label || item.key)
      const value = cleanText(item.value || item.text)
      const merged = name === '核心参数' && value ? value : `${name} ${value}`.trim()
      if (merged) out.push(merged)
    } else if (typeof item === 'string') {
      const cleaned = cleanText(item)
      if (cleaned) out.push(cleaned)
    }
    if (out.length >= 6) break
  }
  return out
}

export function normalizeKeyParams3(raw, fallbackDims = []) {
  const source = Array.isArray(raw) && raw.length ? raw : fallbackDims
  if (!Array.isArray(source)) return []
  const out = []
  for (const item of source) {
    let text = ''
    if (typeof item === 'string') {
      text = stripKeyParamPrefix(item)
    } else if (item && typeof item === 'object') {
      const label = cleanText(item.label || item.name || item.key)
      const value = cleanText(item.value || item.text)
      if (label && value) text = label === '核心参数' ? value : `${label}：${value}`
      else text = stripKeyParamPrefix(value || label)
    }
    if (text && !out.includes(text)) out.push(text)
    if (out.length >= 3) break
  }
  return out
}

export function normalizeCaveat(raw) {
  const cleaned = stripDisclaimers(cleanText(raw))
    .replace(/^注意\s*[:：]\s*/u, '')
    .replace(/^[，,。；;、\s]+|[，,。；;、\s]+$/g, '')
    .trim()
  return cleaned || null
}

const COMPARISON_HOSTS_RE = /(^|\.)(jd|tmall|taobao|1688|douyin)\.com$/i

/**
 * Source link whitelist for price comparison quotes.
 * Only https links on known ecommerce domains without credentials or port survive;
 * tracking parameters are stripped so only numeric `id` / `skuId` remain.
 */
export function sanitizeComparisonSourceUrl(href) {
  if (typeof href !== 'string' || !href || href.length > 2048 || /[\u0000-\u0020\u007f]/.test(href)) return null
  let url
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  if (!COMPARISON_HOSTS_RE.test(url.hostname)) return null
  const keep = ['id', 'skuId']
    .filter((key) => /^\d+$/.test(url.searchParams.get(key) || ''))
    .map((key) => `${key}=${url.searchParams.get(key)}`)
  return `${url.origin}${url.pathname}${keep.length ? `?${keep.join('&')}` : ''}`
}

function finitePrice(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/^[¥￥]\s*/, '')
    if (/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
      const parsed = Number(cleaned)
      return Number.isFinite(parsed) ? parsed : null
    }
  }
  return null
}

/**
 * Normalizes multi-platform price samples.
 * Red lines:
 * - When `same_spec === false`, `savingAmount` and `savingRate` MUST be null (and dropped when `dropNonSameSpec`).
 * - When `same_spec` is omitted, inherit `disclaimer` matching `/同款同规格/` if provided.
 * - Quotes > `currentPrice * 5` are dropped as mismatched products.
 * - Expired quotes (`valid_until <= now`) are marked `historical: true` with null saving.
 * - Source links are restricted to the ecommerce domain whitelist with tracking params stripped.
 */
export function normalizePriceSamples(raw, options = {}) {
  if (!Array.isArray(raw)) return []
  const opts = options && typeof options === 'object' ? options : {}
  const currentPrice = finitePrice(opts.currentPrice)
  const hasDisclaimer = typeof opts.disclaimer === 'string'
  const disclaimerSameSpec = hasDisclaimer && /同款同规格/.test(cleanText(opts.disclaimer))
  const dropNonSameSpec = opts.dropNonSameSpec === true
  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const platformName = cleanText(item.platform_name || item.platform)
    const rawComp = item.comparison_price !== undefined && item.comparison_price !== null
      ? item.comparison_price
      : item.price
    const compNum = finitePrice(rawComp)
    const comparisonPrice = formatMajor(rawComp)
    if (!platformName || !comparisonPrice || compNum === null || compNum <= 0) continue
    if (currentPrice !== null && currentPrice > 0 && compNum > currentPrice * 5) continue
    const explicitMark = item.same_spec !== undefined ? item.same_spec : item.sameSpec
    let sameSpec
    if (item.same_spec === false || item.sameSpec === false) sameSpec = false
    else if (explicitMark === true) sameSpec = true
    else if (explicitMark === undefined || explicitMark === null) sameSpec = hasDisclaimer ? disclaimerSameSpec : true
    else sameSpec = Boolean(explicitMark)
    if (dropNonSameSpec && !sameSpec) continue
    const validUntil = cleanText(item.valid_until || item.validUntil) || null
    const historical = Boolean(validUntil) && !(Date.parse(validUntil) > now)
    const rawRate = typeof item.saving_rate === 'string'
      ? item.saving_rate.replace(/%\s*$/, '')
      : item.saving_rate
    const canSave = sameSpec && !historical
    const rawSaving = item.saving_amount !== undefined ? item.saving_amount : item.advantage_amount
    out.push({
      platformName,
      shopName: cleanText(item.shop_name) || null,
      comparisonPrice,
      sameSpec,
      extSpecText: cleanText(item.ext_spec_text) || null,
      savingAmount: canSave ? formatMajor(rawSaving) : null,
      savingRate: canSave ? formatNumber(rawRate) : null,
      comparedAt: cleanText(item.compared_at || item.collected_at) || null,
      validUntil,
      ...(historical ? { historical: true } : {}),
      sourceUrl: sanitizeComparisonSourceUrl(item.source_url),
    })
    if (out.length >= 8) break
  }
  return out
}

/** Normalize a gateway `priceAdvantage` / `price_advantage` envelope with strict rc.11 rules. */
export function normalizePriceAdvantageSamples(value, currentPrice, options = {}) {
  const advantage = value && typeof value === 'object' && !Array.isArray(value) ? value : null
  if (!advantage || (advantage.status && advantage.status !== 'available')) return []
  return normalizePriceSamples(advantage.samples, {
    ...options,
    currentPrice: currentPrice !== undefined ? currentPrice : (advantage.current_landed_price ?? advantage.current_price),
    disclaimer: typeof advantage.disclaimer === 'string' ? advantage.disclaimer : '',
    dropNonSameSpec: true,
  })
}

/**
 * Whitelisted store trust & service guarantee normalizer.
 * Red line: MUST accept both `brand_auths` and `brand_authorizations`, unwrap nested `raw.store`,
 * read top-level `raw.shipping_promise` (object `{ title }` or string), and keep `brandId` when present.
 */
export function normalizeTrust(raw) {
  if (!raw || typeof raw !== 'object') return null
  const st = raw.store && typeof raw.store === 'object' && !Array.isArray(raw.store) ? raw.store : raw
  const rawAuths = Array.isArray(raw.brand_auths)
    ? raw.brand_auths
    : (Array.isArray(raw.brand_authorizations) ? raw.brand_authorizations : [])
  const brandAuths = []
  for (const entry of rawAuths) {
    if (typeof entry === 'string') {
      const brandName = cleanText(entry)
      if (brandName) brandAuths.push({ brandName, status: 'APPROVED' })
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const brandName = cleanText(entry.brand_name || entry.brandName)
    const brandId = textId(entry.brand_id !== undefined ? entry.brand_id : entry.brandId)
    const status = cleanText(entry.status).toUpperCase() || 'APPROVED'
    if (brandName && ['APPROVED', 'PENDING', 'REJECTED'].includes(status)) {
      brandAuths.push({
        ...(brandId ? { brandId } : {}),
        brandName,
        status,
      })
    }
  }
  const sgRaw = raw.service_guarantees && typeof raw.service_guarantees === 'object'
    ? raw.service_guarantees
    : {}
  const rstat = cleanText(sgRaw.return_status || raw.return_status).toUpperCase()
  const returnStatus = ['SUPPORTED', 'NOT_APPLICABLE', 'UNKNOWN'].includes(rstat) ? rstat : 'UNKNOWN'
  const fins = cleanText(sgRaw.freight_insurance || raw.freight_insurance).toUpperCase()
  const freightInsurance = ['INCLUDED', 'NONE', 'UNKNOWN'].includes(fins) ? fins : 'UNKNOWN'
  const storeName = cleanText(st.name || st.store_name || st.storeName || raw.store_name || raw.storeName) || null
  const merchantName = cleanText(st.merchant_name || st.merchantName || raw.merchant_name || raw.merchantName) || null
  const licenseVerified = st.license_verified === true || raw.license_verified === true
  const businessLicenseMasked = cleanText(
    st.license_number_masked
      || st.business_license_masked
      || raw.license_number_masked
      || raw.business_license_masked,
  ) || null
  const returnPolicy = cleanText(sgRaw.return_policy || raw.return_policy) || null
  const shippingRule = cleanText(sgRaw.freight_responsibility || raw.shipping_rule) || null
  const rawPromise = raw.shipping_promise !== undefined ? raw.shipping_promise : sgRaw.shipping_promise
  const promiseTitle = rawPromise && typeof rawPromise === 'object' ? rawPromise.title : rawPromise
  const deliveryPromise = cleanText(promiseTitle || raw.delivery_promise) || null
  if (
    !storeName && !merchantName && !licenseVerified && !businessLicenseMasked
    && !brandAuths.length && returnStatus === 'UNKNOWN' && !returnPolicy && !shippingRule && !deliveryPromise
  ) {
    return null
  }
  return {
    storeName,
    merchantName,
    licenseVerified,
    businessLicenseMasked,
    brandAuths,
    returnStatus,
    returnPolicy,
    shippingRule,
    deliveryPromise,
    freightInsurance,
  }
}

export function normalizeBrandProfile(raw) {
  if (!raw || typeof raw !== 'object') return null
  const brandName = cleanText(raw.brand_name || raw.brandName)
  const summary = cleanText(raw.summary) || null
  const qualifications = (Array.isArray(raw.qualifications) ? raw.qualifications : [])
    .map((q) => cleanText(q))
    .filter(Boolean)
    .slice(0, 10)
  const rawCount = Number(raw.citation_count)
  const citationCount = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0
  if (!brandName && !summary && !qualifications.length) return null
  return { brandName, summary, qualifications, citationCount }
}

const OFFICIAL_EVIDENCE_HOST_RE = /(^|\.)(nmpa\.gov\.cn|samr\.gov\.cn|gov\.cn|filtalgo\.com)$/i

function isWhitelistedEvidenceUrl(url) {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port && OFFICIAL_EVIDENCE_HOST_RE.test(parsed.hostname)
  } catch {
    return false
  }
}

export function normalizeRegulatoryEvidence(raw, options = {}) {
  const container = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  const list = Array.isArray(raw)
    ? raw
    : (container
        ? (Array.isArray(container.regulatory_evidence)
            ? container.regulatory_evidence
            : (Array.isArray(container.evidences)
                ? container.evidences
                : (Array.isArray(container.items) ? container.items : [])))
        : [])
  if (!list.length) return []
  const topRecordNo = cleanText(
    (container && (container.record_no || container.recordNo))
      || (options && (options.recordNo || options.record_no))
      || '',
  ) || null
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const publisher = cleanText(item.publisher)
    const summary = cleanText(item.summary)
    const publicUrl = sanitizeLink(item.public_url || item.publicUrl)
    const hasOfficialUrl = isWhitelistedEvidenceUrl(publicUrl)
    if ((!publisher || !summary) && !hasOfficialUrl) continue
    const rawType = cleanText(item.source_type || item.sourceType).toUpperCase()
    const itemRecordNo = cleanText(item.record_no || item.recordNo) || topRecordNo || null
    const itemRecordId = cleanText(item.record_id || item.recordId) || itemRecordNo || null
    out.push({
      sourceType: rawType === 'BRAND_OFFICIAL' ? 'BRAND_OFFICIAL' : 'REGULATORY',
      publisher: publisher || '官方监管公示',
      recordNo: itemRecordNo,
      recordId: itemRecordId,
      summary,
      collectedAt: cleanText(item.collected_at || item.collectedAt) || '',
      publicUrl,
    })
    if (out.length >= 10) break
  }
  return out
}

const CITATION_KINDS = new Set(['REGULATORY', 'PLATFORM_INTERNAL', 'PUBLIC_WEB', 'PUBLIC_REVIEW'])

const DETAIL_REVIEW_RATING_LABELS = Object.freeze({
  GOOD: '好评',
  MODERATE: '中评',
  WORSE: '差评',
  好评: '好评',
  中评: '中评',
  差评: '差评',
})

/**
 * Normalizes `filtmall.product-detail/v1` `reviews` block.
 * Red lines:
 * - Strict whitelist: only `BUYER_REVIEW` (or `PLATFORM_BUYER_REVIEW`) and `TESTER_FEEDBACK`
 *   (or `TESTER_REVIEW`) verbatim items are retained; any external/ecommerce reviews are dropped.
 * - Preserves cloud order (`BUYER_REVIEW` first, `TESTER_FEEDBACK` second), capped at 5 items.
 * - `buyerCount` strictly counts `BUYER_REVIEW` entries (positive integer override or counted
 *   fallback), never mixing `TESTER_FEEDBACK`.
 * - Returns `null` when both `summary` and `items` are empty so the UI hides the section silently.
 */
const SYSTEM_DEFAULT_REVIEW_RE = /^(?:系统默认好评|默认好评|此用户没有填写评价|该用户没有填写评价|用户未填写评价)[。！!.、\s]*$/u

function isSystemDefaultReview(content) {
  return !content || SYSTEM_DEFAULT_REVIEW_RE.test(content)
}

function cleanReviewSkuSpec(value) {
  const spec = cleanText(value)
  if (!spec) return ''
  // Backend occasionally leaks a SKU thumbnail URL into `skuSpec`; never render a URL as spec text.
  if (/^(?:https?:\/\/|data:)/i.test(spec)) return ''
  return spec
}

export function normalizeDetailReviews(raw) {
  if (!raw || typeof raw !== 'object') return null
  const summary = cleanText(raw.summary)
  const queriedAt = cleanText(raw.queried_at || raw.queriedAt)
  const rawBuyerCount = raw.buyer_count !== undefined ? raw.buyer_count : raw.buyerCount
  const rawItems = Array.isArray(raw.items) ? raw.items : []
  const items = []
  let buyerSeen = 0
  let droppedDefaultBuyers = 0
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue
    const rawType = cleanText(entry.source_type || entry.sourceType).toUpperCase()
    let sourceType = null
    if (rawType === 'BUYER_REVIEW' || rawType === 'PLATFORM_BUYER_REVIEW') {
      sourceType = 'BUYER_REVIEW'
    } else if (rawType === 'TESTER_FEEDBACK' || rawType === 'TESTER_REVIEW') {
      sourceType = 'TESTER_FEEDBACK'
    }
    if (!sourceType) continue
    const content = cleanText(entry.content)
    if (isSystemDefaultReview(content)) {
      if (sourceType === 'BUYER_REVIEW') droppedDefaultBuyers += 1
      continue
    }
    if (sourceType === 'BUYER_REVIEW') buyerSeen += 1
    const rawRating = cleanText(entry.rating)
    const rating = DETAIL_REVIEW_RATING_LABELS[rawRating.toUpperCase()] || DETAIL_REVIEW_RATING_LABELS[rawRating] || ''
    const publishedAt = cleanText(entry.published_at || entry.publishedAt).slice(0, 10)
    const item = {
      sourceType,
      authorMasked: cleanText(entry.author_masked || entry.authorMasked || entry.author),
      rating,
      skuSpec: cleanReviewSkuSpec(entry.sku_spec || entry.skuSpec),
      publishedAt,
      content,
      organizer: sourceType === 'TESTER_FEEDBACK' ? cleanText(entry.organizer) : '',
      benefitDisclosure: sourceType === 'TESTER_FEEDBACK'
        ? cleanText(entry.benefit_disclosure || entry.benefitDisclosure)
        : '',
    }
    items.push(item)
    if (items.length >= 5) break
  }
  const adjustedRawCount = Number.isInteger(rawBuyerCount) && rawBuyerCount > 0
    ? Math.max(0, rawBuyerCount - droppedDefaultBuyers)
    : 0
  const buyerCount = adjustedRawCount > 0 ? Math.max(adjustedRawCount, buyerSeen) : buyerSeen
  if (!summary && !items.length) return null
  return {
    summary,
    queriedAt,
    buyerCount,
    items,
  }
}

export function normalizeCitations(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const title = stripRefTokens(item.title)
    if (!title) continue
    const rawIdx = Number(item.index)
    const index = Number.isInteger(rawIdx) && rawIdx >= 1 ? rawIdx : out.length + 1
    const rawKind = cleanText(item.kind).toUpperCase()
    out.push({
      index,
      kind: CITATION_KINDS.has(rawKind) ? rawKind : 'PUBLIC_WEB',
      title,
      note: stripRefTokens(item.note) || null,
      url: sanitizeLink(item.url),
    })
    if (out.length >= 20) break
  }
  return out
}

function inferUnitPrice(priceFormatted, specText) {
  if (!priceFormatted || !specText) return ''
  const num = Number.parseFloat(String(priceFormatted).replace(/[^0-9.]/g, ''))
  if (!Number.isFinite(num) || num <= 0) return ''
  const pieceMatch = /(\d+(?:\.\d+)?)\s*片/u.exec(specText)
  if (pieceMatch) {
    const cnt = Number.parseFloat(pieceMatch[1])
    if (cnt > 0) return `折合 ¥${(num / cnt).toFixed(2)} / 片`
  }
  const gramMatch = /(\d+(?:\.\d+)?)\s*(?:g|G|克)(?![a-zA-Z])/u.exec(specText)
  if (gramMatch) {
    const grams = Number.parseFloat(gramMatch[1])
    if (grams > 0) return `折合 ¥${((num * 100) / grams).toFixed(2)} / 100g`
  }
  const mlMatch = /(\d+(?:\.\d+)?)\s*(?:ml|mL|ML|毫升)/u.exec(specText)
  if (mlMatch) {
    const ml = Number.parseFloat(mlMatch[1])
    if (ml > 0) return `折合 ¥${((num * 100) / ml).toFixed(2)} / 100ml`
  }
  return ''
}

export function normalizeProductCard(document, payload, product, schema, index) {
  if (!product || typeof product !== 'object') return null
  const goodsId = textId(product.goods_id)
  const skuId = textId(product.sku_id)
  const title = cleanText(product.title) || cleanText(payload.fallbackText) || '未命名商品'
  const advantage = payload.price_advantage && typeof payload.price_advantage === 'object' ? payload.price_advantage : null
  const brandKnowledge = payload.brand_knowledge && typeof payload.brand_knowledge === 'object' ? payload.brand_knowledge : null
  const brandProfile = normalizeBrandProfile(payload.brand)
  const trust = normalizeTrust(payload.trust)
  const image = imageVariants(product.thumbnail)
  const price = formatMajor(product.price_amount)
  const spec = cleanText(product.spec_summary)
  const dimensions = normalizeDimensions(payload.dimensions)
  const keyParams3 = normalizeKeyParams3(payload.key_params_3 || product.key_params_3, payload.dimensions)
  const matchPercent = normalizeMatchPercent(
    payload.match_percent !== undefined ? payload.match_percent : product.match_percent,
  )
  const hitTags = normalizeHitTags(payload.hit_tags || product.hit_tags)
  const caveat = normalizeCaveat(payload.caveat || product.caveat)
  const priceSamples = normalizePriceSamples(payload.price_samples || product.price_samples)
  const regulatoryEvidence = normalizeRegulatoryEvidence(payload.regulatory_evidence)
  const citations = normalizeCitations(payload.citations)
  const unitPrice = cleanText(product.unit_price) || inferUnitPrice(price, spec) || inferUnitPrice(price, title)
  return {
    id: goodsId || skuId || `${document.document_id || 'doc'}#${index}`,
    documentId: document.document_id || null,
    revision: document.revision ?? null,
    schema,
    rank: typeof product.rank === 'number' ? product.rank : typeof payload.rank === 'number' ? payload.rank : index,
    title,
    subtitle: cleanText(product.subtitle),
    price,
    priceText: price,
    originalPrice: formatMajor(product.original_price_amount),
    currency: cleanText(product.currency) || 'CNY',
    spec,
    unitPrice,
    thumbnail: image.src,
    thumbnailFallback: image.fallbackSrc,
    availability: AVAILABILITY_LABELS[product.availability] || '',
    availabilityCode: cleanText(product.availability),
    goodsId,
    skuId,
    score: formatNumber(payload.score),
    matchPercent,
    hitTags,
    keyParams3,
    dimensions,
    caveat,
    priceSamples,
    trust,
    brandProfile,
    regulatoryEvidence,
    citations,
    overview: stripDisclaimers(stripFilingNumbers(cleanText(payload.product_overview))),
    reason: stripDisclaimers(stripFilingNumbers(cleanText(payload.recommendation_reason))),
    brand: (brandKnowledge ? cleanText(brandKnowledge.brand_name) : '') || (brandProfile ? brandProfile.brandName : ''),
    store: cleanText(product.store_name || product.storeName || product.shop_name || product.shopName) || (trust && trust.storeName) || '',
    advantage: advantage
      ? {
          platform: cleanText(advantage.platform_name),
          current: formatMajor(advantage.current_price),
          comparison: formatMajor(advantage.comparison_price),
          saving: formatMajor(advantage.saving_amount),
          comparedAt: cleanText(advantage.compared_at),
          sourceUrl: sanitizeLink(advantage.source_url),
        }
      : null,
    url: productUrl(goodsId, skuId),
    verifiedAt: cleanText(product.verified_at),
  }
}

function pickProduct(document, payload, product, schema, index) {
  return normalizeProductCard(document, payload, product, schema, index)
}

function sanitizeImage(value) {
  const text = cleanText(value)
  if (!text || text.length > 2048) return ''
  if (!/^(https:\/\/|data:image\/)/.test(text)) return ''
  return text
}

/**
 * Product images are tall posters, and the storefront's `style/400X400` thumbnail is a square
 * crop — it cuts the poster's top and bottom off. Ask OSS for a width-bounded resize instead
 * (`m_lfit` keeps the aspect ratio) and keep the uncropped original as an on-error fallback.
 */
function imageVariants(value) {
  const text = sanitizeImage(value)
  if (!text) return { src: '', fallbackSrc: '' }
  try {
    const url = new URL(text)
    url.search = ''
    const original = url.toString()
    // Built by concatenation on purpose: URLSearchParams would percent-encode the slash and
    // comma, and OSS expects the processing expression literally.
    return { src: `${original}?x-oss-process=image/resize,m_lfit,w_480`, fallbackSrc: original }
  } catch {
    return { src: text, fallbackSrc: text }
  }
}

/** All product cards of this turn, ordered by block and rank. */
export function collectProducts(documents) {
  const products = []
  for (const document of documents || []) {
    if (!document || document.deleted) continue
    const kind = cleanText(document.kind)
    if (!kind.startsWith(PRODUCT_KIND_PREFIX)) continue
    const value = document.value || {}
    const block = value.block || {}
    const schema = cleanText(block.schema) || kind.slice(PRODUCT_KIND_PREFIX.length)
    const payload = block.payload || {}
    if (PRODUCT_DETAIL_SCHEMAS.has(schema) || PRODUCT_COMPARE_SCHEMAS.has(schema) || PRODUCT_ANALYSIS_SCHEMAS.has(schema)) {
      continue
    }
    if (PRODUCT_CARD_SCHEMAS.has(schema)) {
      const product = payload.product
      const picked = pickProduct(document, payload, product, schema, products.length + 1)
      if (picked) products.push(picked)
    } else if (PRODUCT_LIST_SCHEMAS.has(schema)) {
      for (const product of Array.isArray(payload.products) ? payload.products : []) {
        const picked = pickProduct(document, payload, product, schema, products.length + 1)
        if (picked) products.push(picked)
      }
    } else if (cleanText(block.fallbackText)) {
      products.push({
        id: `${document.document_id || 'doc'}#${products.length + 1}`,
        documentId: document.document_id || null,
        revision: document.revision ?? null,
        schema,
        rank: products.length + 1,
        title: cleanText(block.fallbackText),
        subtitle: '',
        price: null,
        priceText: null,
        originalPrice: null,
        currency: 'CNY',
        spec: '',
        unitPrice: '',
        thumbnail: '',
        thumbnailFallback: '',
        availability: '',
        availabilityCode: '',
        goodsId: null,
        skuId: null,
        score: null,
        matchPercent: null,
        hitTags: [],
        keyParams3: [],
        dimensions: [],
        caveat: null,
        priceSamples: [],
        trust: null,
        brandProfile: null,
        regulatoryEvidence: [],
        citations: [],
        overview: '',
        reason: '',
        brand: '',
        store: '',
        advantage: null,
        url: null,
        verifiedAt: '',
      })
    }
  }
  return products
}

function extractPayload(doc) {
  if (!doc || typeof doc !== 'object') return { documentId: null, revision: null, payload: null }
  const info = blockInfoOf(doc)
  if (info) {
    return {
      documentId: doc.document_id || null,
      revision: doc.revision ?? null,
      payload: info.payload,
    }
  }
  if (doc.value && typeof doc.value === 'object' && doc.value.block && typeof doc.value.block.payload === 'object') {
    return {
      documentId: doc.document_id || null,
      revision: doc.revision ?? null,
      payload: doc.value.block.payload,
    }
  }
  return {
    documentId: doc.document_id || null,
    revision: doc.revision ?? null,
    payload: doc,
  }
}

/**
 * Normalizes a `filtmall.product-detail/v1` block into a structured detail view.
 * Red line: `customerServiceUrl` only trusts an authoritative HTTPS URL from backend,
 * never synthesizes `/pages/im/chat`.
 */
export function normalizeProductDetail(doc) {
  const { documentId, revision, payload } = extractPayload(doc)
  if (!payload || typeof payload !== 'object') return null
  const title = cleanText(payload.title)
  if (!title) return null
  const goodsId = textId(payload.goods_id || payload.goodsId)
  const skuId = textId(payload.sku_id || payload.skuId)
  const price = formatMajor(payload.price !== undefined ? payload.price : payload.price_amount)
  const originalPrice = formatMajor(
    payload.origin_price !== undefined ? payload.origin_price : payload.original_price_amount,
  )
  const spec = cleanText(payload.spec || payload.spec_summary)
  const image = imageVariants(payload.thumbnail)
  const rawTrust = payload.trust && typeof payload.trust === 'object' ? payload.trust : {}
  const trust = normalizeTrust(rawTrust)
  const customerServiceUrl = sanitizeLink(
    payload.customer_service_url
      || payload.im_url
      || rawTrust.customer_service_url
      || rawTrust.im_url,
  )
  const skus = (Array.isArray(payload.skus) ? payload.skus : [])
    .filter((entry) => entry && typeof entry === 'object' && cleanText(entry.spec || entry.spec_summary))
    .slice(0, 12)
    .map((entry) => {
      const availCode = cleanText(entry.availability)
      const isOut = availCode === 'out_of_stock' || entry.disabled === true
      return {
        skuId: textId(entry.sku_id || entry.skuId),
        spec: cleanText(entry.spec || entry.spec_summary),
        price: formatMajor(entry.price !== undefined ? entry.price : entry.price_amount),
        isCurrent: entry.current === true || entry.is_current === true,
        isOutOfStock: isOut,
        availability: AVAILABILITY_LABELS[availCode] || (isOut ? '缺货' : '有货'),
      }
    })
  const groupedParams = (Array.isArray(payload.param_groups) ? payload.param_groups : [])
    .filter((grp) => grp && typeof grp === 'object')
    .slice(0, 8)
    .map((grp) => ({
      group: cleanText(grp.group || grp.title) || '参数',
      items: (Array.isArray(grp.items) ? grp.items : [])
        .filter((p) => p && typeof p === 'object' && cleanText(p.label) && cleanText(p.value))
        .slice(0, 30)
        .map((p) => ({ label: cleanText(p.label), value: cleanText(p.value) })),
    }))
    .filter((grp) => grp.items.length > 0)
  const fullParams = (Array.isArray(payload.full_params) ? payload.full_params : [])
    .filter((p) => p && typeof p === 'object' && cleanText(p.label) && cleanText(p.value))
    .slice(0, 100)
    .map((p) => ({ label: cleanText(p.label), value: cleanText(p.value) }))
  return {
    documentId,
    revision,
    goodsId,
    skuId,
    title,
    subtitle: cleanText(payload.subtitle),
    thumbnail: image.src,
    thumbnailFallback: image.fallbackSrc,
    price,
    originalPrice,
    spec,
    unitPrice: cleanText(payload.unit_price) || inferUnitPrice(price, spec),
    availability: AVAILABILITY_LABELS[payload.availability] || '',
    availabilityCode: cleanText(payload.availability),
    matchPercent: normalizeMatchPercent(payload.match_percent),
    hitTags: normalizeHitTags(payload.hit_tags),
    reason: stripDisclaimers(stripFilingNumbers(cleanText(payload.reason || payload.recommendation_reason))),
    caveat: normalizeCaveat(payload.caveat),
    depuffSummary: cleanText(payload.depuff_line || payload.depuff_summary) || null,
    skus,
    trust,
    priceSamples: normalizePriceSamples(payload.price_samples),
    brandProfile: normalizeBrandProfile(payload.brand),
    groupedParams,
    fullParams,
    regulatoryEvidence: normalizeRegulatoryEvidence(payload.regulatory_evidence),
    reviews: normalizeDetailReviews(payload.reviews),
    citations: normalizeCitations(payload.citations),
    customerServiceUrl,
    url: sanitizeLink(payload.url) || productUrl(goodsId, skuId),
  }
}

/** Normalizes a `filtmall.product-compare/v1` block into a side-by-side comparison view. */
export function normalizeProductCompare(doc) {
  const { documentId, revision, payload } = extractPayload(doc)
  if (!payload || typeof payload !== 'object') return null
  const rawItems = Array.isArray(payload.items) ? payload.items : (Array.isArray(payload) ? payload : [])
  const items = rawItems
    .filter((entry) => entry && typeof entry === 'object' && cleanText(entry.title))
    .slice(0, 4)
    .map((entry, idx) => {
      const goodsId = textId(entry.goods_id || entry.goodsId)
      const skuId = textId(entry.sku_id || entry.skuId)
      const title = cleanText(entry.title)
      const price = formatMajor(entry.price !== undefined ? entry.price : entry.price_amount)
      const spec = cleanText(entry.spec || entry.spec_summary)
      const image = imageVariants(entry.thumbnail)
      const dimensions = (Array.isArray(entry.dimensions) ? entry.dimensions : [])
        .slice(0, 12)
        .map((dim) => {
          if (dim && typeof dim === 'object') {
            const label = cleanText(dim.label || dim.name || dim.key)
            const value = cleanText(dim.value || dim.text)
            return label && value ? { label, value } : null
          }
          if (typeof dim === 'string' && cleanText(dim)) {
            return { label: '', value: cleanText(dim) }
          }
          return null
        })
        .filter(Boolean)
      const keyParams3 = normalizeKeyParams3(entry.key_params_3, dimensions)
      return {
        id: goodsId || skuId || `${documentId || 'cmp'}#${idx + 1}`,
        rank: typeof entry.rank === 'number' ? entry.rank : idx + 1,
        goodsId,
        skuId,
        title,
        thumbnail: image.src,
        thumbnailFallback: image.fallbackSrc,
        price,
        originalPrice: formatMajor(entry.origin_price !== undefined ? entry.origin_price : entry.original_price_amount),
        spec,
        unitPrice: cleanText(entry.unit_price) || inferUnitPrice(price, spec),
        matchPercent: normalizeMatchPercent(entry.match_percent),
        hitTags: normalizeHitTags(entry.hit_tags),
        keyParams3,
        dimensions,
        priceSamples: normalizePriceSamples(entry.price_samples),
        reason: stripDisclaimers(stripFilingNumbers(cleanText(entry.reason || entry.recommendation_reason))),
        caveat: normalizeCaveat(entry.caveat),
        url: sanitizeLink(entry.url) || productUrl(goodsId, skuId),
      }
    })
  if (items.length < 2) return null
  return { documentId, revision, items }
}

/** Normalizes `filtmall.product-analysis/v1` (and `filtmall.product-research/v1`) into an analysis card. */
export function normalizeProductAnalysis(doc) {
  const { documentId, revision, payload: rawPayload } = extractPayload(doc)
  if (!rawPayload || typeof rawPayload !== 'object') return null
  let payload = rawPayload
  if (!('summary' in payload) && ('product' in payload || 'feedback' in payload || 'knowledge' in payload)) {
    const prod = payload.product && typeof payload.product === 'object' ? payload.product : {}
    const title = cleanText(prod.title || prod.goodsName) || '商品深度调研'
    const degraded = Boolean(payload.partialDegraded)
    payload = {
      mode: prod.goodsId || prod.goods_id ? 'in_stock' : 'external',
      goods_id: prod.goods_id || prod.goodsId || null,
      sku_id: prod.sku_id || prod.skuId || null,
      title,
      summary: `已完成商品公开信息与口碑调研整理。${degraded ? '（部分来源本次降级，已基于已核实资料收敛结论）' : ''}`,
      pros: [],
      cons: [],
      caveat: '外部评价仅提炼共性观点与适用建议，具体以实物包装为准。',
      citations: [],
    }
  }
  const title = cleanText(payload.title)
  const summary = cleanText(payload.summary)
  if (!title || !summary) return null
  const mode = payload.mode === 'in_stock' ? 'in_stock' : 'external'
  const goodsId = textId(payload.goods_id || payload.goodsId)
  const skuId = textId(payload.sku_id || payload.skuId)
  const image = imageVariants(payload.thumbnail)
  const facts = (Array.isArray(payload.facts) ? payload.facts : [])
    .map((entry) => cleanText(entry))
    .filter(Boolean)
    .slice(0, 12)
  const depuffs = (Array.isArray(payload.depuffs) ? payload.depuffs : [])
    .filter((entry) => entry && typeof entry === 'object' && cleanText(entry.claim) && cleanText(entry.reality))
    .slice(0, 8)
    .map((entry) => ({ claim: cleanText(entry.claim), reality: cleanText(entry.reality) }))
  const pros = (Array.isArray(payload.pros) ? payload.pros : [])
    .map((entry) => cleanText(entry))
    .filter(Boolean)
    .slice(0, 10)
  const cons = (Array.isArray(payload.cons) ? payload.cons : [])
    .map((entry) => cleanText(entry))
    .filter(Boolean)
    .slice(0, 10)
  return {
    documentId,
    revision,
    mode,
    goodsId,
    skuId,
    title,
    confirmedVersion: cleanText(payload.confirmed_version) || null,
    priceSummary: cleanText(payload.price_summary) || null,
    thumbnail: image.src,
    thumbnailFallback: image.fallbackSrc,
    url: mode === 'in_stock' ? (sanitizeLink(payload.url) || productUrl(goodsId, skuId)) : null,
    summary,
    facts,
    depuffs,
    pros,
    cons,
    hasReviews: Boolean(payload.has_reviews),
    caveat: normalizeCaveat(payload.caveat),
    citations: normalizeCitations(payload.citations),
  }
}

/**
 * Normalizes a `filtalgo.commerce.orders` document.
 * Orders are sorted with non-CANCELLED (active/in-progress) orders first.
 */
export function normalizeOrdersDocument(doc) {
  if (!doc || typeof doc !== 'object') return null
  const value = doc.value && typeof doc.value === 'object' ? doc.value : doc
  const status = value.status === 'current' || Array.isArray(value.orders) ? 'current' : 'unavailable'
  const rawOrders = Array.isArray(value.orders) ? value.orders : []
  const normalized = []
  for (const order of rawOrders) {
    if (!order || typeof order !== 'object') continue
    const orderSn = cleanText(order.order_sn || order.sn || order.orderSn)
    if (!orderSn) continue
    const rawStatus = cleanText(order.status || order.order_status || order.rawStatus).toUpperCase()
    const statusLabel = cleanText(order.status_label) || ORDER_STATUS_LABELS[rawStatus] || rawStatus || '状态未知'
    const rawItems = Array.isArray(order.items) ? order.items : []
    const items = rawItems
      .filter((item) => item && typeof item === 'object')
      .slice(0, 20)
      .map((item) => {
        const price = formatMajor(item.price) || formatMinor(item.unit_price)
        return {
          title: cleanText(item.title) || '商品',
          spec: cleanText(item.spec),
          quantity: Number.isInteger(item.quantity) && item.quantity >= 0 ? item.quantity : 1,
          price,
          thumbnail: sanitizeImage(item.thumbnail || item.image),
          goodsId: textId(item.goods_id || item.goodsId),
          skuId: textId(item.sku_id || item.skuId),
        }
      })
    const amount = formatMajor(order.payable_amount ?? order.payable ?? order.total_amount)
      || formatMinor(order.payable_amount ?? order.total_amount)
      || null
    normalized.push({
      orderSn,
      rawStatus,
      status: statusLabel,
      createdAt: cleanText(order.created_at || order.create_time || order.createdAt),
      storeName: cleanText(order.store_name || order.shop_name || order.storeName),
      amount,
      items,
      orderUrl: toMobileUrl(order.order_url || order.orderUrl),
      paymentUrl: rawStatus === 'UNPAID' ? toMobileUrl(order.payment_url || order.paymentUrl) : null,
    })
  }
  const active = normalized.filter((o) => o.rawStatus !== 'CANCELLED')
  const cancelled = normalized.filter((o) => o.rawStatus === 'CANCELLED')
  const ordered = [...active, ...cancelled]
  const rawPage = value.page && typeof value.page === 'object' ? value.page : null
  const page = rawPage
    ? {
        number: Number.isInteger(rawPage.number ?? rawPage.current) ? (rawPage.number ?? rawPage.current) : 1,
        size: Number.isInteger(rawPage.size) ? rawPage.size : ordered.length,
        total: Number.isInteger(rawPage.total) ? rawPage.total : ordered.length,
        hasMore: rawPage.hasMore === true || (Number.isInteger(rawPage.total) && rawPage.total > ordered.length),
      }
    : null
  return {
    documentId: doc.document_id || null,
    revision: doc.revision ?? null,
    status,
    orders: ordered,
    totalCount: page && Number.isInteger(page.total) && page.total >= ordered.length ? page.total : ordered.length,
    page,
  }
}

/** Collects the latest P3 detail / compare / analysis / orders cards from a turn's documents. */
export function collectP3Cards(documents) {
  const detailDoc = latestBlockBySchemas(documents, PRODUCT_DETAIL_SCHEMAS)
  const compareDoc = latestBlockBySchemas(documents, PRODUCT_COMPARE_SCHEMAS)
  const analysisDoc = latestBlockBySchemas(documents, PRODUCT_ANALYSIS_SCHEMAS)
  const ordersDoc = latestDocument(documents, ORDERS_DOCUMENT_KIND)
  return {
    detailCard: detailDoc ? normalizeProductDetail(detailDoc) : null,
    compareCard: compareDoc ? normalizeProductCompare(compareDoc) : null,
    analysisCard: analysisDoc ? normalizeProductAnalysis(analysisDoc) : null,
    ordersCard: ordersDoc ? normalizeOrdersDocument(ordersDoc) : null,
  }
}

/**
 * Normalize one `filtalgo.commerce.cart`-shaped value into the client's cart view.
 *
 * Shared by the A2A document reader and the `/shop` command path: the gateway tool result
 * carries the same `status/items/cart_url` structure once mapped, so both readers produce
 * one shape and the cart page never branches on where a snapshot came from.
 */
export function normalizeCartValue(value, documentId = null) {
  const source = value && typeof value === 'object' ? value : {}
  const status = source.status === 'current' ? 'current' : 'unavailable'
  const items = status === 'current' && Array.isArray(source.items)
    ? source.items
        .filter((item) => item && typeof item === 'object' && typeof item.sku_id === 'string')
        .map((item) => ({
          skuId: item.sku_id,
          goodsId: cleanText(item.goods_id) || null,
          title: cleanText(item.title) || '商品',
          spec: cleanText(item.spec),
          price: formatMajor(item.price),
          quantity: Number.isInteger(item.quantity) ? item.quantity : null,
          checked: item.checked === true,
          thumbnail: sanitizeImage(item.thumbnail),
          url: productUrl(cleanText(item.goods_id) || null, item.sku_id),
        }))
    : []
  const checked = items.filter((item) => item.checked)
  return {
    documentId: documentId || null,
    status,
    items,
    counts: {
      selectedKinds: checked.length,
      selectedQuantity: checked.reduce((sum, item) => sum + (item.quantity || 0), 0),
      totalKinds: items.length,
      totalQuantity: items.reduce((sum, item) => sum + (item.quantity || 0), 0),
    },
    links: normalizeLinks([{ rel: 'cart', href: source.cart_url }]),
    observedAt: cleanText(source.observed_at),
  }
}
