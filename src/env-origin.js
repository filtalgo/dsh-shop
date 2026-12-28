/**
 * Derive mobile H5 (`m.filtalgo.com`) and PC buyer (`buyer.filtalgo.com`) origins
 * from an environment's auth, gateway, or control URL.
 *
 * - Hostname starting with `pre-` -> `https://pre-m.filtalgo.com` / `https://pre-buyer.filtalgo.com`
 * - Hostname starting with `dev-` -> `https://dev-m.filtalgo.com` / `https://dev-buyer.filtalgo.com`
 * - Everything else (prod / empty / invalid) -> `https://m.filtalgo.com` / `https://buyer.filtalgo.com`
 */

const PROD_MALL_ORIGIN = 'https://m.filtalgo.com'

export function envPrefixOf(...origins) {
  for (const originOrUrl of origins) {
    if (typeof originOrUrl !== 'string' || !originOrUrl.trim()) continue
    let host = ''
    try {
      host = new URL(originOrUrl.trim()).hostname.toLowerCase()
    } catch {
      host = originOrUrl.trim().toLowerCase()
    }
    if (host.startsWith('pre-')) return 'pre-'
    if (host.startsWith('dev-')) return 'dev-'
  }
  return ''
}

export function resolveMallOrigin(...origins) {
  return `https://${envPrefixOf(...origins)}m.filtalgo.com`
}

export function resolveBuyerOrigin(...origins) {
  return `https://${envPrefixOf(...origins)}buyer.filtalgo.com`
}

let activeMallOrigin = PROD_MALL_ORIGIN

export function setActiveMallOrigin(...origins) {
  activeMallOrigin = resolveMallOrigin(...origins)
  return activeMallOrigin
}

export function getActiveMallOrigin(...overrides) {
  const prefix = envPrefixOf(...overrides)
  if (prefix) return `https://${prefix}m.filtalgo.com`
  return activeMallOrigin
}

const BUYER_MOBILE_PATHS = Object.freeze({
  '/cart': '/pages/tabbar/cart',
  '/customer-service': '/pages/im/index',
  '/user/home/orderCenter/myOrder': '/pages/mine/order/list',
  '/user/home/orderCenter/orderDetail': '/pages/mine/order/detail',
})

const BUYER_HOST_RE = /^(pre-|dev-)?buyer\.filtalgo\.com$/i
const CUSTOMER_SERVICE_PATH_RE = /^\/customer-service\/?$/i
const CONTROL_CHAR_RE = /[\u0000-\u0020\u007f]/u
const STORE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Synthesize the M-site H5 IM customer-service URL directly from `storeId` (zero permission required).
 * Follows `CustomerServiceEntryService.java` parameter order and omits empty optional params.
 */
export function buildMobileCustomerServiceUrl({
  storeId,
  scene = 'general',
  goodsId = '',
  skuId = '',
  orderSn = '',
  afterSaleSn = '',
  mallOrigin = '',
} = {}) {
  const sid = typeof storeId === 'string' || typeof storeId === 'number' ? String(storeId).trim() : ''
  if (!STORE_ID_RE.test(sid)) return ''
  const origin = mallOrigin ? resolveMallOrigin(mallOrigin) : getActiveMallOrigin()
  const params = new URLSearchParams()
  const pairs = [
    ['userId', sid],
    ['scene', typeof scene === 'string' && scene.trim() ? scene.trim() : 'general'],
    ['storeId', sid],
    ['goodsId', goodsId],
    ['skuId', skuId],
    ['orderSn', orderSn],
    ['afterSaleSn', afterSaleSn],
  ]
  for (const [key, raw] of pairs) {
    const val = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : ''
    if (val) params.set(key, val)
  }
  return `${origin}/pages/im/index?${params.toString()}`
}

/**
 * Normalize a customer-service entry URL to the mobile H5 IM page (`<prefix>m.filtalgo.com/pages/im/index`).
 *
 * - Rejects non-strings, empty/control-char/oversized (>2048) strings, non-https, or URLs with credentials/port.
 * - Rewrites `buyer.filtalgo.com/customer-service` (with or without `pre-`/`dev-` prefix and trailing slash)
 *   to `<prefix>m.filtalgo.com/pages/im/index` on prod, pre, and dev alike, preserving query and hash.
 * - Rewrites prod `m.filtalgo.com` to `<activePrefix>m.filtalgo.com` when the active environment is non-prod.
 */
export function normalizeCustomerServiceUrl(href, overrideMallOrigin) {
  if (typeof href !== 'string') return ''
  const raw = href.trim()
  if (!raw || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) return ''
  let url
  try {
    url = new URL(raw)
  } catch {
    return ''
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return ''
  const host = url.hostname.toLowerCase()
  const activePrefix = envPrefixOf(overrideMallOrigin || getActiveMallOrigin())
  const buyerMatch = BUYER_HOST_RE.exec(host)
  if (buyerMatch && CUSTOMER_SERVICE_PATH_RE.test(url.pathname)) {
    const prefix = buyerMatch[1] ? buyerMatch[1].toLowerCase() : activePrefix
    const next = new URL(`https://${prefix}m.filtalgo.com/pages/im/index`)
    next.search = url.search
    next.hash = url.hash
    return next.toString()
  }
  if (host === 'm.filtalgo.com' && activePrefix) {
    url.hostname = `${activePrefix}m.filtalgo.com`
    return url.toString()
  }
  return rewriteToActiveMallOrigin(url.toString(), overrideMallOrigin)
}

/**
 * When the active environment is non-prod (`pre-m.filtalgo.com` or `dev-m.filtalgo.com`),
 * rewrite prod mall/buyer URLs (`https://m.filtalgo.com/...` or `https://buyer.filtalgo.com/...`)
 * to the active environment's H5 origin. On `prod`, returns `href` unchanged.
 */
export function rewriteToActiveMallOrigin(href, overrideMallOrigin) {
  if (typeof href !== 'string' || !href.trim()) return href
  const targetOrigin = overrideMallOrigin
    ? resolveMallOrigin(overrideMallOrigin)
    : getActiveMallOrigin()
  if (targetOrigin === PROD_MALL_ORIGIN) return href
  let url
  try {
    url = new URL(href.trim())
  } catch {
    return href
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return href
  const host = url.hostname.toLowerCase()
  if (host !== 'm.filtalgo.com' && host !== 'buyer.filtalgo.com') return href
  const targetHost = new URL(targetOrigin).hostname
  if (host === 'buyer.filtalgo.com') {
    if (url.pathname === '/payment/cashier') {
      const scenes = url.searchParams.getAll('paymentScene')
      const numbers = url.searchParams.getAll('orderSn')
      const fields = { TRADE: 'trade_sn', ORDER: 'order_sn', RECHARGE: 'recharge_sn' }
      const blocked = ['trade_sn', 'order_sn', 'recharge_sn', 'sn', 'orderType']
      if (
        scenes.length === 1
        && fields[scenes[0]]
        && numbers.length === 1
        && numbers[0].trim()
        && !blocked.some((k) => url.searchParams.has(k))
      ) {
        const next = new URL(`https://${targetHost}/pages/mine/payment/payOrder`)
        for (const [key, value] of url.searchParams) {
          if (key === 'paymentScene' || key === 'orderSn') continue
          next.searchParams.append(key, value)
        }
        next.searchParams.append(fields[scenes[0]], numbers[0])
        next.hash = url.hash
        return next.toString()
      }
    }
    if (BUYER_MOBILE_PATHS[url.pathname]) {
      const next = new URL(`https://${targetHost}${BUYER_MOBILE_PATHS[url.pathname]}`)
      next.search = url.search
      next.hash = url.hash
      return next.toString()
    }
  }
  url.hostname = targetHost
  return url.toString()
}
