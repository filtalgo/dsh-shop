/**
 * Turns raw Control documents into the stable structures the plugin renders.
 *
 * Field names and money conventions mirror the shipped shopping client
 * (`项目源码/Filtmall-Shopping-Skill/scripts/cards.py` and `commerce_render.py`) so the
 * plugin shows the same facts the official Skill shows, not a private reinterpretation:
 * product prices are major units, cart prices are major units, checkout prices and amounts
 * are `{ currency, minor_units }` divided by 100.
 */

const PRODUCT_KIND_PREFIX = 'filtalgo.shopping.block:'
const PRODUCT_LIST_SCHEMAS = new Set(['filtmall.products/v1', 'filtmall.products/v2'])
const PRODUCT_CARD_SCHEMAS = new Set(['filtmall.product-card/v1', 'filtmall.product-card/v2'])
const PRODUCT_URL_BASE = 'https://m.filtalgo.com/pages/goods/product/detail'
const CURRENCY_SYMBOLS = { CNY: '¥', USD: '$', EUR: '€', GBP: '£' }
const LINK_RELS = new Set(['payment', 'checkout', 'after_sale', 'cart'])
const BUYER_HOSTS = {
  'buyer.filtalgo.com': 'm.filtalgo.com',
}
const BUYER_PATHS = {
  '/cart': '/pages/tabbar/cart',
  '/user/home/orderCenter/myOrder': '/pages/mine/order/list',
  '/user/home/orderCenter/orderDetail': '/pages/mine/order/detail',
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
  if (!mapped) return safe
  if (url.pathname === '/payment/cashier') {
    const scenes = url.searchParams.getAll('paymentScene')
    const numbers = url.searchParams.getAll('orderSn')
    const fields = { TRADE: 'trade_sn', ORDER: 'order_sn', RECHARGE: 'recharge_sn' }
    if (scenes.length !== 1 || !fields[scenes[0]] || numbers.length !== 1 || !numbers[0].trim()) return safe
    for (const blocked of ['trade_sn', 'order_sn', 'recharge_sn', 'sn', 'orderType']) {
      if (url.searchParams.has(blocked)) return safe
    }
    const next = new URL(`https://${mapped}/pages/mine/payment/payOrder`)
    for (const [key, value] of url.searchParams) {
      if (key === 'paymentScene' || key === 'orderSn') continue
      next.searchParams.append(key, value)
    }
    next.searchParams.append(fields[scenes[0]], numbers[0])
    next.hash = url.hash
    return next.toString()
  }
  if (BUYER_PATHS[url.pathname]) {
    const next = new URL(`https://${mapped}${BUYER_PATHS[url.pathname]}`)
    next.search = url.search
    next.hash = url.hash
    return next.toString()
  }
  return safe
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
  const url = new URL(PRODUCT_URL_BASE)
  url.searchParams.set('goodsId', goodsId)
  if (skuId) url.searchParams.set('skuId', skuId)
  return url.toString()
}

function pickProduct(document, payload, product, schema, index) {
  if (!product || typeof product !== 'object') return null
  const goodsId = textId(product.goods_id)
  const skuId = textId(product.sku_id)
  const title = cleanText(product.title) || cleanText(payload.fallbackText) || '未命名商品'
  const advantage = payload.price_advantage && typeof payload.price_advantage === 'object' ? payload.price_advantage : null
  const brand = payload.brand_knowledge && typeof payload.brand_knowledge === 'object' ? payload.brand_knowledge : null
  const image = imageVariants(product.thumbnail)
  return {
    id: goodsId || skuId || `${document.document_id || 'doc'}#${index}`,
    documentId: document.document_id || null,
    revision: document.revision ?? null,
    schema,
    rank: typeof product.rank === 'number' ? product.rank : typeof payload.rank === 'number' ? payload.rank : index,
    title,
    subtitle: cleanText(product.subtitle),
    price: formatMajor(product.price_amount),
    priceText: formatMajor(product.price_amount),
    originalPrice: formatMajor(product.original_price_amount),
    currency: cleanText(product.currency) || 'CNY',
    spec: cleanText(product.spec_summary),
    thumbnail: image.src,
    thumbnailFallback: image.fallbackSrc,
    availability: AVAILABILITY_LABELS[product.availability] || '',
    availabilityCode: cleanText(product.availability),
    goodsId,
    skuId,
    score: formatNumber(payload.score),
    overview: stripDisclaimers(stripFilingNumbers(cleanText(payload.product_overview))),
    reason: stripDisclaimers(stripFilingNumbers(cleanText(payload.recommendation_reason))),
    brand: brand ? cleanText(brand.brand_name) : '',
    store: cleanText(product.store_name || product.storeName || product.shop_name || product.shopName),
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
        thumbnail: '',
        thumbnailFallback: '',
        availability: '',
        availabilityCode: '',
        goodsId: null,
        skuId: null,
        score: null,
        overview: '',
        reason: '',
        brand: '',
        advantage: null,
        url: null,
        verifiedAt: '',
      })
    }
  }
  return products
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
